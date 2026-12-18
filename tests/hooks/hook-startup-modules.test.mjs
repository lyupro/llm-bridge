/** Pins when the installed worktree hooks load their startup dependencies (OW-139 D1). */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { encodeSnapshot } from '../../src/home/lib/meta/snapshot-format.mjs';
import { assertBudget, recordStartup } from '../cli/startup-load-recorder.mjs';
import { makeHomeImage } from '../home-image.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const LOCK = 'worktree-lock';
const WITNESS = 'worktree-witness';
const WRITE = 'echo changed > CHANGELOG.md';
const RUNS_ROOT = 'lib/runner/runs-root.mjs';
const LIVE_RUNS = 'hooks/live-runs.mjs';
const VERDICT = 'lib/meta/verdict.mjs';
const WITNESS_MODULES = ['lib/meta/environment.mjs', VERDICT, 'lib/runner/git-state.mjs'];

async function fixture(t) {
  const home = await makeHomeImage(t);
  const root = makeTempTree('worktree-hook-startup-');
  const repo = path.join(root, 'repository');
  const runsRoot = path.join(root, 'runs');
  await fs.mkdir(repo);
  await fs.mkdir(runsRoot);
  return { home, repo, runsRoot };
}

async function addLiveBuild({ repo, runsRoot }) {
  const dir = path.join(runsRoot, 'project', 'active-run');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'status.json'), JSON.stringify({
    state: 'running',
    pid: process.pid,
    process_started_at: performance.timeOrigin,
    agent: 'codex-build',
    slug: 'hook-startup-test',
    repo,
  }), 'utf8');
  await fs.writeFile(path.join(dir, 'heartbeat'), 'progress\n', 'utf8');
  return dir;
}

async function witnessFixture(t) {
  const context = await fixture(t);
  const git = spawnSync('git', ['init', '-q', context.repo], { encoding: 'utf8', windowsHide: true });
  assert.ifError(git.error);
  assert.equal(git.status, 0, git.stderr);
  const dir = await addLiveBuild(context);
  // The witness needs a compatible clean baseline to report the real out-of-scope change.
  await fs.writeFile(path.join(dir, 'state-before.txt'), encodeSnapshot([]), 'utf8');
  await fs.writeFile(path.join(dir, 'scope.txt'), 'src/**\n', 'utf8');
  await fs.writeFile(path.join(context.repo, 'CHANGELOG.md'), 'changed by another hand\n', 'utf8');
  return context;
}

async function runHook(name, { home, repo, runsRoot }, command, failedModule) {
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: repo });
  const failedURL = failedModule && pathToFileURL(path.join(home, failedModule)).href;
  const result = await recordStartup(['hook', name], {
    home, input, failedURL, env: { LLM_BRIDGE_RUNS_ROOT: runsRoot },
  });
  assert.ok(result.loaded.has(`home/hooks/${name}.mjs`), 'The installed hook must be loaded');
  return result;
}

function assertSilent(child) {
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  assert.equal(child.stdout, '');
}

function assertUnloaded(loaded, files) {
  for (const file of files) assert.ok(!loaded.has(`home/${file}`), `Hook startup loaded ${file}`);
}

function assertLoadFailure(child, hook) {
  assert.equal(child.status, 1, child.stderr);
  assert.equal(child.stdout, '');
  assert.equal(child.stderr, `llm-bridge hook: guard "${hook}" did not run: injected command module load failure. Run llm-bridge doctor.\n`);
}

test('worktree-lock on pwd skips the run lookup', async (t) => {
  const { child, loaded } = await runHook(LOCK, await fixture(t), 'pwd');
  assertSilent(child);
  assertUnloaded(loaded, [RUNS_ROOT, LIVE_RUNS]);
  // Measured 16 files with the launcher and write-intent parser.
  assertBudget(loaded, 19);
});

test('worktree-lock on a recognised write without a live build loads the run lookup', async (t) => {
  const { child, loaded } = await runHook(LOCK, await fixture(t), WRITE);
  assertSilent(child);
  assert.ok(loaded.has(`home/${RUNS_ROOT}`));
  assert.ok(loaded.has(`home/${LIVE_RUNS}`));
  assertUnloaded(loaded, ['lib/write-meta.mjs', ...WITNESS_MODULES]);
  // Measured 48 files including run ownership and retired-root diagnostics.
  assertBudget(loaded, 51);
});

test('worktree-witness on pwd without a live build only looks for an owner', async (t) => {
  const { child, loaded } = await runHook(WITNESS, await fixture(t), 'pwd');
  assertSilent(child);
  assert.ok(loaded.has(`home/${RUNS_ROOT}`));
  assert.ok(loaded.has(`home/${LIVE_RUNS}`));
  assertUnloaded(loaded, WITNESS_MODULES);
  // Measured 47 files. The live-run scan still reaches the snapshot codec via meta/paths.
  assertBudget(loaded, 50);
});

for (const [missing, present, text] of [
  ['state-before.txt', 'scope.txt', 'src/**\n'],
  ['scope.txt', 'state-before.txt', encodeSnapshot([])],
]) {
  test(`worktree-witness skips comparison when the live build lacks ${missing}`, async (t) => {
    const context = await fixture(t);
    const dir = await addLiveBuild(context);
    await fs.writeFile(path.join(dir, present), text, 'utf8');
    const { child, loaded } = await runHook(WITNESS, context, 'pwd');
    assertSilent(child);
    assertUnloaded(loaded, WITNESS_MODULES);
  });
}

test('worktree-lock denies a recognised write inside a live build repository', async (t) => {
  const context = await fixture(t);
  const dir = await addLiveBuild(context);
  const { child } = await runHook(LOCK, context, WRITE);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  const output = JSON.parse(child.stdout).hookSpecificOutput;
  assert.equal(output.hookEventName, 'PreToolUse');
  assert.equal(output.permissionDecision, 'deny');
  assert.ok(output.permissionDecisionReason.startsWith(
    `Worktree lock denied Bash: ${path.join(context.repo, 'CHANGELOG.md')} is inside repository ${context.repo}, held by live run folder ${dir} `,
  ), output.permissionDecisionReason);
});

test('worktree-witness reports a stray change after a shell call with no recognisable write', async (t) => {
  const { child, loaded } = await runHook(WITNESS, await witnessFixture(t), 'pwd');
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  const output = JSON.parse(child.stdout).hookSpecificOutput;
  assert.equal(output.hookEventName, 'PostToolUse');
  assert.match(output.additionalContext, /^WORKTREE WITNESS —/);
  assert.ok(output.additionalContext.includes('slug hook-startup-test): CHANGELOG.md.'));
  for (const file of WITNESS_MODULES) assert.ok(loaded.has(`home/${file}`), `Witness did not load ${file}`);
});

test('worktree-lock reports a lazy run lookup load failure to the launcher', async (t) => {
  const { child } = await runHook(LOCK, await fixture(t), WRITE, RUNS_ROOT);
  assertLoadFailure(child, LOCK);
});

test('worktree-witness reports a lazy verdict load failure to the launcher', async (t) => {
  const { child } = await runHook(WITNESS, await witnessFixture(t), 'pwd', VERDICT);
  assertLoadFailure(child, WITNESS);
});
