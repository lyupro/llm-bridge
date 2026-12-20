#!/usr/bin/env node
/**
 * PostToolUse witness for shell writes into a live codex-build repository.
 *
 * A shell can write through Python, redirection, or any other command while bypassing the
 * file-tool lock. That is how the orchestrator changed CHANGELOG.md during the 2026-08-16
 * split-guard run and made an honest build appear out of scope. This hook compares the live
 * run's recorded git state with the repository after every shell tool and reports changes
 * outside the run's declared scope without claiming who made them. On 2026-11-04 the
 * witness blamed one session for another session's edits and ordered it to revert them.
 * Revert only your own edits; leave other writers' changes alone and report them.
 * The 2026-09-19 run accused itself of editing its own artifacts: the witness must use
 * the verdict's snapshot and environment split, not a second definition of changed work.
 */
import fs from 'node:fs';
import path from 'node:path';
import { SHELL_TOOLS } from '../lib/hook-definitions.mjs';
import { parseJsonText } from '../lib/json-file.mjs';
import { runsRoot } from '../lib/runner/runs-root.mjs';
import { allLiveRuns, normalizePath } from './live-runs.mjs';

const SHELL_TOOL_NAMES = new Set(SHELL_TOOLS);
const pass = () => process.exit(0);

function readRequired(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

let input;
try {
  input = parseJsonText('stdin', fs.readFileSync(0, 'utf8'));
} catch {
  pass();
}

if (!input || typeof input !== 'object' || Array.isArray(input)) pass();
if (!SHELL_TOOL_NAMES.has(input.tool_name)) pass();
const cwd = normalizePath(input.cwd);
if (!cwd) pass();

let liveRuns;
try {
  liveRuns = allLiveRuns(runsRoot());
} catch {
  pass();
}
const owner = liveRuns.find(({ status }) => {
  if (status.agent !== 'codex-build') return false;
  const repository = normalizePath(status.repo);
  return Boolean(repository) && (cwd === repository || cwd.startsWith(`${repository}/`));
});
if (!owner) pass();

const { dir, status } = owner;
const beforeText = readRequired(path.join(dir, 'state-before.txt'));
const scopeText = readRequired(path.join(dir, 'scope.txt'));
if (beforeText === null || scopeText === null) pass();

// OW-139 D1: only a live owner's evidence calls for comparing the tree. Let the launcher
// report a load failure before the advisory checks can turn an error into a silent pass.
const { compareSnapshots } = await import('../lib/meta/snapshot-format.mjs');
const { splitRunChanges } = await import('../lib/meta/environment.mjs');
const { outOfScope } = await import('../lib/meta/verdict.mjs');
const { git, worktreeSnapshot } = await import('../lib/runner/git-state.mjs');
let outside;
try {
  const patterns = scopeText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!patterns.length) pass();
  // The shared snapshot returns empty output on git errors; do not call that a restored tree.
  const repository = git(status.repo, ['rev-parse', '--is-inside-work-tree']);
  if (repository.error || repository.status !== 0 || repository.stdout?.trim() !== 'true') pass();
  // Plan_73 / 2026-09-30: a damaged or incompatible baseline proves neither a clean
  // tree nor a stray edit. The advisory witness stays silent when the codec refuses it.
  const afterText = worktreeSnapshot(status.repo);
  const comparison = compareSnapshots(beforeText, afterText);
  if (!comparison.ok) pass();
  const { work } = splitRunChanges(dir, comparison.changed, { before: beforeText, after: afterText });
  outside = outOfScope(work, patterns);
} catch {
  pass();
}
if (!outside.length) pass();

const folder = path.basename(dir);
const paths = outside.join(', ');
process.stdout.write(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'PostToolUse',
    additionalContext: `WORKTREE WITNESS — the run's own folder, environment paths and gitignored `
      + `files are already excluded. These paths changed outside the scope of live run folder ${dir} `
      + `(agent ${status.agent}, slug ${status.slug}): ${paths}. The snapshot does not show who changed `
      + `these paths; they may be yours, another session's or a tool's. If they are your own edits, `
      + `revert them or stop the run with llm-bridge stop ${folder}, and keep further changes out `
      + `of this tree until the run ends. If they are not yours, leave them alone and report them `
      + `to the operator, because reverting would destroy someone else's work.`,
  },
}));
