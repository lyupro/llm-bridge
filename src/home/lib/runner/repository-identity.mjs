/** Captures and publishes the selected repository's identity for OW-098 D17. */
import fs from 'node:fs';
import path from 'node:path';
import { writeRunJsonAtomic } from '../atomic-json.mjs';
import { git } from './git-state.mjs';

export const REPOSITORY_IDENTITY_FILE = 'repository-identity.json';
export const REPOSITORY_IDENTITY_VERSION = 1;
export const IDENTITY_REASON = Object.freeze({
  GIT_UNAVAILABLE: 'git_unavailable',
  NOT_A_REPOSITORY: 'not_a_repository',
  SHALLOW_HISTORY: 'shallow_history',
  PROBE_FAILED: 'probe_failed',
});

// D17 bounds each Git call so a stalled probe cannot hold up run registration indefinitely.
const GIT_TIMEOUT_MS = 20_000;
const REDIRECT_ENV_KEYS = new Set([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE',
  'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE', 'GIT_REPLACE_REF_BASE',
  'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
]);
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REF_NAME = /^refs\/[^\x00-\x20\x7f]+$/;
const NOT_A_REPOSITORY = /^fatal: not a git repository(?:$| \(or any (?:of the parent directories|parent up to mount point\b))/;
// OW-098 step 7.2a acceptance found that adding a Git note introduced a second root.
// Scope both listings to history refs. Remote-tracking refs include orphan branches across clones.
const REF_LIST_ARGS = [
  'for-each-ref', '--format=%(objectname) %(objecttype) %(refname)', 'refs/heads', 'refs/tags', 'refs/remotes',
];

function identityRecord(gitCommonDir, rootCommits, reason) {
  return Object.freeze({ version: REPOSITORY_IDENTITY_VERSION, gitCommonDir, rootCommits, reason });
}

function probeEnvironment(baseEnv) {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    const name = process.platform === 'win32' ? key.toUpperCase() : key;
    if (REDIRECT_ENV_KEYS.has(name) || name === 'LC_ALL' || name === 'GIT_NO_REPLACE_OBJECTS') delete env[key];
  }
  env.LC_ALL = 'C';
  // A replacement can rewrite the parent graph even when its ref is outside the seed set.
  env.GIT_NO_REPLACE_OBJECTS = '1';
  return env;
}

function oid(value) {
  if (!OBJECT_ID.test(value)) throw new Error('Expected a full Git object ID');
  return value;
}

function booleanAnswer(value) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error('Expected a Git boolean answer');
}

function realGitPath(value) {
  if (!path.isAbsolute(value)) throw new Error('Expected an absolute Git path');
  return fs.realpathSync(value);
}

function readHead(runGit) {
  const ref = runGit(['symbolic-ref', '--quiet', '--no-recurse', 'HEAD'], { allowAbsent: true });
  if (ref !== null && !REF_NAME.test(ref)) throw new Error('Invalid symbolic HEAD');
  const commit = runGit(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { allowAbsent: true });
  if (commit !== null) return { ref, commit: oid(commit) };

  // A dangling symbolic ref can be omitted from for-each-ref even though the branch exists.
  if (!ref?.startsWith('refs/heads/') ||
      runGit(['symbolic-ref', '--quiet', '--no-recurse', ref], { allowAbsent: true }) !== null) {
    throw new Error('HEAD could not be verified as a commit or an unborn branch');
  }
  return { ref, commit: null };
}

function readRefCommits(runGit, listing) {
  const refs = new Map();
  for (const row of listing ? listing.split(/\r?\n/) : []) {
    let [id, type, ref, extra] = row.split(' ');
    if (extra !== undefined || !REF_NAME.test(ref) || refs.has(ref)) throw new Error('Invalid Git ref row');
    oid(id);
    if (type === 'tag') {
      id = oid(runGit(['rev-parse', '--verify', `${id}^{}`]));
      type = runGit(['cat-file', '-t', id]);
    }
    if (type !== 'commit' && type !== 'tree' && type !== 'blob') throw new Error('Invalid Git ref object type');
    refs.set(ref, type === 'commit' ? id : null);
  }
  return refs;
}

export function captureRepositoryIdentity(repoRoot, options = {}) {
  let gitCommonDir = null;
  let failureReason = IDENTITY_REASON.PROBE_FAILED;
  try {
    if (typeof repoRoot !== 'string' || repoRoot === '') throw new Error('Expected the selected repository path');
    const { baseEnv = process.env } = options;
    const env = probeEnvironment(baseEnv);
    const runGit = (args, { input, allowAbsent = false, discover = false } = {}) => {
      const { error, status, signal, stdout, stderr } = git(repoRoot, args, env, { input, timeout: GIT_TIMEOUT_MS });
      if (error?.code === 'ENOENT') failureReason = IDENTITY_REASON.GIT_UNAVAILABLE;
      const diagnostic = stderr?.trim() ?? '';
      if (!error && !signal && stdout === '') {
        if (discover && status === 128 && NOT_A_REPOSITORY.test(diagnostic)) {
          failureReason = IDENTITY_REASON.NOT_A_REPOSITORY;
        }
        if (allowAbsent && status === 1 && !diagnostic) return null;
      }
      if (error || signal || status !== 0 || diagnostic || typeof stdout !== 'string') {
        throw error ?? new Error(diagnostic || `Git probe exited with ${signal ?? status}`);
      }
      return stdout.replace(/\r?\n$/, '');
    };

    gitCommonDir = realGitPath(runGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], { discover: true }));
    const bare = booleanAnswer(runGit(['rev-parse', '--is-bare-repository']));
    const topLevel = realGitPath(runGit(['rev-parse', bare ? '--absolute-git-dir' : '--show-toplevel']));
    if (path.relative(fs.realpathSync(repoRoot), topLevel) !== '') throw new Error('Git discovered a different root');

    const isShallow = () => booleanAnswer(runGit(['rev-parse', '--is-shallow-repository']));
    if (isShallow()) return identityRecord(gitCommonDir, null, IDENTITY_REASON.SHALLOW_HISTORY);

    const listing = runGit(REF_LIST_ARGS);
    const head = readHead(runGit);
    const refs = readRefCommits(runGit, listing);
    // D17 follows the exact-ref absence rule: an existing branch with an unresolved HEAD is a failure.
    if (head.ref !== null && (head.commit === null ? refs.has(head.ref) : refs.get(head.ref) !== head.commit)) {
      throw new Error('HEAD disagrees with the ref listing');
    }
    const seeds = new Set([...refs.values()].filter((id) => id !== null));
    if (head.ref === null) seeds.add(head.commit);

    let roots = [];
    if (seeds.size > 0) {
      const input = `${[...seeds].join('\n')}\n`;
      roots = runGit(['rev-list', '--max-parents=0', '--stdin'], { input }).split(/\r?\n/).map(oid);
    }

    // D17 uses pinned IDs for the walk and rejects changes visible across the probe.
    const currentHead = readHead(runGit);
    if (currentHead.ref !== head.ref || currentHead.commit !== head.commit || runGit(REF_LIST_ARGS) !== listing || isShallow()) {
      throw new Error('Repository state changed during capture');
    }
    return identityRecord(gitCommonDir, Object.freeze([...new Set(roots)].sort()), null);
  } catch {
    return identityRecord(gitCommonDir, null, failureReason);
  }
}

export function publishRepositoryIdentity(runDir, record) {
  writeRunJsonAtomic(path.join(runDir, REPOSITORY_IDENTITY_FILE), record);
}
