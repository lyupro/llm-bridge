/** Determines whether a repository root is the effective Codex home directory. */
import fs from 'node:fs';
import path from 'node:path';
import { resolveCodexHome } from '../codex-home.mjs';

function realpath(input) {
  try {
    return fs.realpathSync.native(input);
  } catch {
    return undefined;
  }
}

export function codexHomeRootIdentity({ repoRoot, env, homedir, childCwd }) {
  if (repoRoot === undefined || env === undefined || homedir === undefined) {
    throw new TypeError('repoRoot, env and homedir are required');
  }
  const codexHome = resolveCodexHome({ env, homedir });
  // Plan_86 D1 leaves relative homes unresolved because their interpretation by the child is unproven,
  // even with childCwd available. A Windows root without a drive or share depends on the current drive.
  if (!path.isAbsolute(codexHome) || (process.platform === 'win32' && path.parse(codexHome).root.length === 1)) {
    return { outcome: 'unknown', reason: 'relative-home', repoRoot, codexHome };
  }

  const resolvedRepoRoot = realpath(repoRoot);
  const resolvedCodexHome = realpath(codexHome);
  const result = (outcome, reason) => ({
    outcome,
    reason,
    repoRoot: resolvedRepoRoot ?? repoRoot,
    codexHome: resolvedCodexHome ?? codexHome,
  });

  let homeStat;
  try {
    // Plan_86 D1 distinguishes a missing home from a realpath failure for a directory that exists.
    homeStat = fs.statSync(resolvedCodexHome ?? codexHome, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return result('no-match', 'home-missing');
    return result('unknown', resolvedCodexHome ? 'home-stat-failed' : 'home-realpath-failed');
  }
  if (!homeStat.isDirectory()) return result('no-match', 'home-not-directory');
  if (!resolvedCodexHome) return result('unknown', 'home-realpath-failed');
  if (!resolvedRepoRoot) return result('unknown', 'repo-realpath-failed');

  let repoStat;
  try {
    repoStat = fs.statSync(resolvedRepoRoot, { bigint: true });
  } catch {
    return result('unknown', 'repo-stat-failed');
  }
  if (!repoStat.isDirectory()) return result('unknown', 'repo-not-directory');

  if (homeStat.ino && repoStat.ino) {
    return homeStat.dev === repoStat.dev && homeStat.ino === repoStat.ino
      ? result('match', 'same-directory-id')
      : result('no-match', 'different-directory-id');
  }
  // Plan_86 D1 accepts exact canonical paths when IDs are unavailable because case folding can merge
  // distinct directories on Windows.
  return resolvedRepoRoot === resolvedCodexHome
    ? result('match', 'same-realpath')
    : result('unknown', 'directory-id-unavailable');
}
