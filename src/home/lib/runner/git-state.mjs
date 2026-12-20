/**
 * Reads the repository a run works in: what the tree looks like, what changed, what is
 * under review.
 *
 * Everything here answers a question about the repository and nothing here decides anything
 * about the run. The launcher takes the "before" answers, the worker takes the "after" ones,
 * and write-meta.mjs compares them — which only works while both halves ask git in exactly
 * the same words, so they ask it here.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { gitArgs, gitEnv, gitExecutable, runGit } from './git-exec.mjs';
import { runsRoot } from './runs-root.mjs';
import { commitNames, diffNames, listIndexedGitlinks, listUntrackedPaths, numstatRows, porcelainPaths } from './git-paths.mjs';
import { submoduleContentRows } from './submodule-content.mjs';
import { encodeSnapshot } from '../meta/snapshot-format.mjs';
import { isChangesetValue } from '../order-values.mjs';

export const MAX_LOG = 256 * 1024 * 1024;
const IDENTITY_QUERIES = new Set(['cat-file', 'for-each-ref', 'rev-list', 'rev-parse', 'symbolic-ref']);

export const git = (repo, args, env, { input, timeout } = {}) => {
  // Repository identity ignores replacement objects. The Git policy strips GIT_* variables.
  const command = env?.GIT_NO_REPLACE_OBJECTS === '1' ? ['--no-replace-objects', ...args] : args;
  const options = { maxBuffer: MAX_LOG, env: { ...process.env, ...env }, input };
  // OW-098 bounds each identity query. These commands need the common Git policy flags, without
  // the filter preflight used for status and diff. runGit does not forward spawn timeouts.
  if (timeout !== undefined && IDENTITY_QUERIES.has(args[0])) {
    // The identity caller passes its complete environment. Merging process.env would let the
    // Windows `Path` key revive a PATH the caller emptied, so Git would be found when it must not.
    const identityEnv = env ?? process.env;
    const executable = gitExecutable(identityEnv);
    if (!executable) return runGit(repo, command, { ...options, env: identityEnv });
    return spawnSync(executable, gitArgs(repo, command), {
      encoding: 'utf8', windowsHide: true, ...options, env: gitEnv(identityEnv), timeout,
    });
  }
  return runGit(repo, command, options);
};

/**
 * Prefix of the run folders as seen from inside the repository, or null when they live
 * outside it. ~/.claude hosts both the dispatchers and every run folder, so a run against
 * ~/.claude sees the runner's own artifacts as work: one failed with “out-of-scope changes”
 * listing its own git-after.txt. The snapshot has to skip them — they are the measuring
 * instrument, not the measurement.
 */
export function runsPrefixInside(repo) {
  const rel = path.relative(repo, runsRoot());
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return `${rel.split(path.sep).join('/')}/`;
}

/**
 * State of the worktree in terms of actual content, not porcelain letters: line counts
 * per tracked file plus content hashes of untracked ones. A porcelain code stays ` M` when Codex
 * edits an already-modified file, so comparing codes would report "0 files changed" for
 * a run that did real work.
 */
export function worktreeSnapshot(repo, ignoredPaths = []) {
  const skip = runsPrefixInside(repo);
  const ignored = new Set(ignoredPaths);
  // `--no-renames` because every reader of this snapshot compares paths against a scope: with
  // rename detection on, numstat prints one row spelled `old => new` (or `dir/{a => b}/file`),
  // which is not a path and matches no pattern — an in-scope rename would be judged a stray, and
  // the witness named that token at the orchestrator on 2026-09-20. Without it a rename is a
  // deletion plus an addition: two rows, both real paths, both judged on their own merits.
  // Plan_73 D4 preserves the existing git-failure meaning: no rows from that listing.
  const tracked = (numstatRows(repo) ?? [])
    .filter((row) => !ignored.has(row.path) && !(skip && row.path.startsWith(skip)))
    .map((row) => ({ path: row.path, state: `${row.added}\t${row.deleted}` }));
  const untracked = (listUntrackedPaths(repo) ?? [])
    .filter((file) => !ignored.has(file) && !(skip && `${file}/`.startsWith(skip)))
    .map((file) => ({ path: file, state: untrackedState(path.join(repo, file), { followSymlinks: true }) }));
  // OW-102 D1: a frozen path keeps its content state even if Git reclassifies it during the run.
  const scoped = [...ignored].map((file) => ({ path: file, state: untrackedState(path.join(repo, file), { repoRoot: repo }) }));
  const submodules = submoduleContentRows(repo, { skip, ignored });
  const submodulePaths = new Set(submodules.map((row) => row.path));
  // An unreadable child may also have an indexed gitlink diff. Keep one row with the read failure.
  const ordinary = [...tracked, ...untracked].filter((row) => !submodulePaths.has(row.path));
  return encodeSnapshot([...ordinary, ...scoped, ...submodules]);
}

/**
 * Size plus sha256 of an untracked file, read in chunks so a large one does not have to fit in
 * memory. A file that vanished after listing is `missing`; one that cannot be read (on Windows a
 * file held by another process) is `unreadable` rather than an exception that stops the run.
 */
export function untrackedState(file, { followSymlinks = false, repoRoot } = {}) {
  let fd;
  try {
    const hash = createHash('sha256');
    if (!followSymlinks) {
      // OW-102 D1: a frozen path can be a link or its parent can be replaced with one.
      if (repoRoot) {
        const resolvedParent = fs.realpathSync(path.dirname(file));
        const parent = path.relative(fs.realpathSync(repoRoot), resolvedParent);
        if (parent === '..' || parent.startsWith(`..${path.sep}`) || path.isAbsolute(parent)) return 'U\tunreadable';
        file = path.join(resolvedParent, path.basename(file));
      }
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) {
        const link = fs.readlinkSync(file, { encoding: 'buffer' });
        return `U\t${link.length}:${hash.update(link).digest('hex')}`;
      }
      if (!stat.isFile()) return 'U\tunreadable';
    }
    const flags = followSymlinks ? 'r' : fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(file, flags);
    const chunk = Buffer.alloc(1024 * 1024);
    let bytes = 0;
    for (let read; (read = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0; bytes += read) {
      hash.update(chunk.subarray(0, read));
    }
    return `U\t${bytes}:${hash.digest('hex')}`;
  } catch (error) {
    return error.code === 'ENOENT' || (!followSymlinks && error.code === 'ENOTDIR') ? 'U\tmissing' : 'U\tunreadable';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * The commit a run starts and ends on. A delegated run is forbidden to commit — the
 * orchestrator has to see the edits uncommitted in order to accept them — and comparing
 * HEAD either side is the only way to know whether that held. Empty for a repo without
 * commits, which write-meta.mjs reads as "nothing to compare", not as a violation.
 */
export const headSha = (repo) => (git(repo, ['rev-parse', 'HEAD']).stdout || '').trim();

/**
 * The branch a run starts and ends on. Empty means detached HEAD, which is data to compare,
 * not an error: a run may begin detached and stay that way, or leave the repository detached.
 */
export const branchName = (repo) =>
  (git(repo, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout || '').trim();

/** What exactly is under review, resolved from git rather than from wording. */
export function reviewScope(repo, changeset) {
  // OW-145: a misspelled selector must never review a different diff.
  if (!isChangesetValue(changeset)) throw new TypeError(`Unknown changeset: ${JSON.stringify(changeset)}`);
  if (changeset.startsWith('base:')) {
    const base = changeset.slice(5);
    return {
      label: `branch changes against base ${base}`,
      diffCommand: `git diff ${base}...HEAD`,
      files: diffNames(repo, `${base}...HEAD`) ?? [],
      unmeasuredSubmodules: [],
      submoduleCoverage: 'complete',
    };
  }
  if (changeset.startsWith('commit:')) {
    const sha = changeset.slice(7);
    return {
      label: `commit ${sha}`,
      diffCommand: `git show ${sha}`,
      files: commitNames(repo, sha) ?? [],
      unmeasuredSubmodules: [],
      submoduleCoverage: 'complete',
    };
  }
  // D28: parent porcelain ignores dirty child contents. List the indexed gitlinks without opening them.
  const files = porcelainPaths(repo) ?? [];
  const gitlinks = listIndexedGitlinks(repo);
  return {
    label: 'uncommitted changes (staged, unstaged, untracked)',
    diffCommand: 'git status --porcelain && git diff HEAD',
    files,
    unmeasuredSubmodules: gitlinks ?? [],
    submoduleCoverage: gitlinks === null ? 'incomplete' : 'complete',
  };
}
