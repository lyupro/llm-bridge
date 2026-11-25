/**
 * Writes the evidence a build run leaves of the tree before and after it.
 * The before half was written by the launcher and the after half by the worker, so one artifact pair was
 * named in two files; Plan_60 D3a adds a content baseline and its comparison to both halves.
 */
import fs from 'node:fs';
import path from 'node:path';
import { git, headSha, branchName, worktreeSnapshot } from './git-state.mjs';
import { captureFlagBaseline } from './flag-baseline.mjs';
import { scanRunFlags } from './flag-scan.mjs';
import { createEncodingReport } from './encoding-scan.mjs';
import { resolveIgnoredScope } from './scope-ignored.mjs';
import { parseJsonText } from '../json-file.mjs';

export function writeBuildBefore({ runDir, repoRoot, isGitRepo, scopePatterns }) {
  const ignored = resolveIgnoredScope(repoRoot, scopePatterns);
  // OW-102 D1: preserve exact names that would otherwise collide with line framing.
  const ignoredLines = ignored.map((file) => (/^"|[\r\n]/.test(file) ? JSON.stringify(file) : file) + '\n');
  fs.writeFileSync(path.join(runDir, 'scope-ignored.txt'), ignoredLines.join(''), 'utf8');
  fs.writeFileSync(path.join(runDir, 'head-before.txt'), `${isGitRepo ? headSha(repoRoot) : ''}\n`);
  fs.writeFileSync(path.join(runDir, 'branch-before.txt'), `${isGitRepo ? branchName(repoRoot) : ''}\n`);
  fs.writeFileSync(path.join(runDir, 'git-before.txt'), git(repoRoot, ['-c', 'core.quotepath=false', 'status', '--porcelain']).stdout || '');
  fs.writeFileSync(path.join(runDir, 'state-before.txt'), worktreeSnapshot(repoRoot, ignored));
  captureFlagBaseline({ runDir, repoRoot, isGitRepo });
}

export function readIgnoredScope(runDir) {
  let text;
  try {
    text = fs.readFileSync(path.join(runDir, 'scope-ignored.txt'), 'utf8');
  } catch (error) {
    // OW-102 D1: older run folders have no scoped ignored baseline to replay.
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const file = path.join(runDir, 'scope-ignored.txt');
  return text.split('\n').filter(Boolean).map((line) => line.startsWith('"') ? parseJsonText(file, line) : line);
}

export function writeBuildAfter({ runDir, repoRoot, isGitRepo }) {
  fs.writeFileSync(path.join(runDir, 'head-after.txt'), `${isGitRepo ? headSha(repoRoot) : ''}\n`);
  fs.writeFileSync(path.join(runDir, 'branch-after.txt'), `${isGitRepo ? branchName(repoRoot) : ''}\n`);
  fs.writeFileSync(path.join(runDir, 'git-after.txt'), git(repoRoot, ['-c', 'core.quotepath=false', 'status', '--porcelain']).stdout || '');
  fs.writeFileSync(path.join(runDir, 'state-after.txt'), worktreeSnapshot(repoRoot, readIgnoredScope(runDir)));
  fs.writeFileSync(path.join(runDir, 'diff.stat'), git(repoRoot, ['-c', 'core.quotepath=false', 'diff', '--stat']).stdout || '');
  const encoding = createEncodingReport();
  const scan = scanRunFlags({ runDir, repoRoot, encoding });
  fs.writeFileSync(path.join(runDir, 'flags.txt'), scan.text);
  fs.writeFileSync(path.join(runDir, 'flags-coverage.txt'), scan.coverage.gaps.map((gap) => `${gap}\n`).join(''));
  fs.writeFileSync(path.join(runDir, 'encoding.json'), `${JSON.stringify(encoding, null, 2)}\n`);
}
