/**
 * Resolves existing git-ignored files matched by ordinary scope patterns.
 * Unnamed ignored files stay unmeasured on purpose until full coverage is costed (OW-102 D1).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { globToRegExp, SERVICE_RE } from '../meta/paths.mjs';
import { runsPrefixInside } from './git-state.mjs';

function readIfPresent(read) {
  try {
    return read();
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

function isFile(entry) {
  return entry?.isFile() || entry?.isSymbolicLink();
}

function literalMatch(repoRoot, pattern, excluded) {
  const absolute = path.resolve(repoRoot, pattern);
  const relative = path.relative(repoRoot, absolute).split(path.sep).join('/');
  if (!relative || relative.split('/').includes('..') || path.isAbsolute(relative)) return null;
  if (!globToRegExp(pattern).test(relative) || excluded(relative)) return null;
  return isFile(readIfPresent(() => fs.lstatSync(absolute))) ? relative : null;
}

function globMatcher(pattern) {
  // OW-102 D1: as in the scope-new check, only a slash or globstar can let a match cross a directory.
  const directories = Array.from(pattern.matchAll(/\*\*\/?|\//g), ({ 0: token, index }) => {
    const prefix = pattern.slice(0, index + token.length);
    return globToRegExp(token.endsWith('/') ? prefix : `${prefix}/`);
  });
  return { file: globToRegExp(pattern), directories };
}

function collectGlobMatches(repoRoot, matchers, excluded, readDirectory, candidates) {
  const pending = [{ directory: '', matchers }];
  while (pending.length) {
    const current = pending.pop();
    const entries = readIfPresent(() => readDirectory(path.join(repoRoot, current.directory), { withFileTypes: true }));
    for (const entry of entries ?? []) {
      const relative = current.directory + entry.name;
      if (excluded(relative)) continue;
      if (entry.isDirectory()) {
        const child = relative + '/';
        const reachable = current.matchers.filter(({ directories }) => directories.some((prefix) => prefix.test(child)));
        if (reachable.length) pending.push({ directory: child, matchers: reachable });
      } else if (isFile(entry) && current.matchers.some(({ file }) => file.test(relative))) {
        candidates.add(relative);
      }
    }
  }
}

export function resolveIgnoredScope(repoRoot, patterns, { readDirectory = fs.readdirSync } = {}) {
  if (typeof repoRoot !== 'string' || !repoRoot) throw new TypeError('repoRoot must be a non-empty string');
  if (!Array.isArray(patterns)) throw new TypeError('patterns must be an array');
  const runsPrefix = runsPrefixInside(repoRoot);
  const runsKey = process.platform === 'win32' ? runsPrefix?.toLowerCase() : runsPrefix;
  const excluded = (relative) => {
    const lower = relative.toLowerCase();
    const runsCandidate = process.platform === 'win32' ? lower : relative;
    return lower.split('/').includes('.git') || SERVICE_RE.test(lower + '/') ||
      (runsKey && (runsCandidate + '/').startsWith(runsKey));
  };

  const candidates = new Set();
  const globs = [];
  for (const pattern of patterns) {
    if (/[*?]/.test(pattern)) {
      globs.push(globMatcher(pattern));
    } else {
      const match = literalMatch(repoRoot, pattern, excluded);
      if (match !== null) candidates.add(match);
    }
  }
  if (globs.length) collectGlobMatches(repoRoot, globs, excluded, readDirectory, candidates);
  if (!candidates.size) return [];

  // Use the index so tracked paths with matching ignore rules stay out of the result.
  // Prefix the input paths so Git cannot read a leading colon as pathspec syntax.
  const input = [...candidates].map((candidate) => `./${candidate}\0`).join('');
  const result = spawnSync('git', ['-C', repoRoot, 'check-ignore', '-z', '--stdin'], {
    input,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (result.error) throw result.error;
  if (result.status === 1 || (result.status === 128 && result.stderr.includes('not a git repository'))) return [];
  if (result.status !== 0) throw new Error(`git check-ignore failed in ${repoRoot}: ${result.stderr.trim()}`);
  return result.stdout.split('\0').filter(Boolean).map((name) => name.slice(2)).sort();
}
