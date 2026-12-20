import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { evaluateOrder } from '../../src/home/lib/order-evaluation.mjs';
import { orderLabelReason, orderRuleMessage } from '../../src/home/lib/order-rules.mjs';
import { orderInputName } from '../../src/home/lib/order-schema.mjs';
import { renderConventions } from '../../src/home/lib/runner/conventions.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { runProfile } from '../../src/home/lib/runner/codex-args.mjs';
import { buildLaunchSnapshot } from '../../src/home/lib/runner/launch-snapshot.mjs';
import { passDecision } from '../../src/home/lib/runner/pass-gate.mjs';
import { prepareLaunch } from '../../src/home/lib/runner/prepare-launch.mjs';
import { preflightRefusal, runPhaseDecision } from '../../src/home/lib/runner/preflight.mjs';
import { resolveProjectRunsDir } from '../../src/home/lib/runner/project-dir.mjs';
import { staleOverrideRefusal } from '../../src/home/lib/runner/runs-root.mjs';
import { validateNewScope, validateScope } from '../../src/home/lib/runner/scope-check.mjs';
import { settleTaskDocument } from '../../src/home/lib/runner/task-input.mjs';
import { withTempTree } from '../temp-tree.mjs';

const SLUG = '2026-02-03_prepare-launch';

function fixture(dir, { agent = 'codex-scout', fields = [] } = {}) {
  const repo = path.join(dir, 'repo');
  const root = path.join(dir, 'runs');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '--quiet', repo]);
  fs.writeFileSync(path.join(repo, '.codex-conventions.md'), 'Use the repository conventions.\n', 'utf8');
  const taskFile = path.join(repo, 'order.md');
  fs.writeFileSync(taskFile, [
    `order id: ${SLUG}`, `repository: ${repo}`, `slug: ${SLUG}`, ...fields, '',
    'Inspect how this repository stores its conventions.', '',
    '## Questions', '', '1. [context-only] Where are the conventions stored?', '',
  ].join('\n'), 'utf8');
  const result = evaluateOrder({ agent, taskFilePath: taskFile });
  assert.equal(result.ok, true, result.text);
  assert.ifError(result.taskDocumentError);
  return {
    opts: { agent, 'task-file': 'order.md' },
    document: result,
    cwd: repo,
    runEnv: { budgets: { scout: { default: 10 }, build: { default: 10 } }, models: {} },
    isolationFlags: [],
    resolution: { root, retired: [], staleOverride: null },
    now: new Date(2026, 1, 3, 4, 5, 6),
    platform: process.platform,
    recoveryBrake: { value: 'off' },
    attachAt: () => null,
  };
}

function assertRefusal(result, refusal) {
  assert.deepEqual(result, { refusal });
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.refusal));
}

function buildFixture(dir, fields) {
  const adviceRun = path.join(dir, 'advice');
  fs.mkdirSync(adviceRun);
  fs.writeFileSync(path.join(adviceRun, 'meta.json'), JSON.stringify({
    agent: 'codex-advisor', phase: 'advise', status: 'OK',
  }), 'utf8');
  return fixture(dir, { agent: 'codex-build', fields: [`advice: ${adviceRun}`, ...fields] });
}

function scopeRefusal({ label, pattern, reason, action }) {
  return {
    text: [orderLabelReason(orderInputName(label), orderRuleMessage('scope-pattern-refusal', {
      pattern, reason, action,
    })), orderDiagnosticMessage('run-not-created')].join(' '),
    action: 'usage', exit: EXIT.USAGE,
  };
}

test('prepares the same fresh scout task bytes without creating run paths', () => withTempTree('prepare-scout-', async (dir) => {
  const input = fixture(dir);
  const result = await prepareLaunch(input);
  assert.equal(result.refusal, undefined, result.refusal?.text);
  const top = execFileSync('git', ['-C', input.cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const project = resolveProjectRunsDir(input.resolution.root, top, { create: false }).dir;
  const runDir = path.join(project, '2026-02-03_040506_prepare-launch');
  assert.equal(result.runDir, runDir);
  assert.equal(result.header, input.document.parsed);
  assert.match(result.taskHash, /^[a-f0-9]+$/);
  assert.equal(result.continuationGrant, null);
  assert.equal(result.retryOf, null);
  assert.equal(result.resumedFrom, null);
  assert.ok(Object.isFrozen(result));
  const opts = { ...input.opts, 'task-file': path.join(input.cwd, input.opts['task-file']) };
  const { task: taskText, settled } = settleTaskDocument({
    opts, document: { ...input.document.taskDocument, header: input.document.parsed },
  });
  const launchOpts = { ...opts, ...settled, phase: 'default' };
  const profile = runProfile({ ...launchOpts, models: launchOpts.models || input.runEnv.models });
  const direct = buildLaunchSnapshot({
    opts: launchOpts, profile, taskText, repoRoot: top, isGitRepo: true, runDir,
    advisorTask: null, arbiterInput: null, resumedFrom: null, resumeInputs: null, situationKind: undefined,
    isolationFlags: input.isolationFlags, runEnv: input.runEnv, recoveryBrake: input.recoveryBrake,
    platform: input.platform, reviewScope: null, conventions: renderConventions(top),
  });
  assert.deepEqual(result.snapshot.files.find(({ name }) => name === 'task.md').bytes,
    direct.files.find(({ name }) => name === 'task.md').bytes);
  for (const target of [input.resolution.root, project, runDir]) assert.equal(fs.existsSync(target), false, target);
}));

test('returns the launcher phase refusal before attachment', () => withTempTree('prepare-phase-', async (dir) => {
  const input = fixture(dir, { agent: 'codex-advisor', fields: ['phase: advise'] });
  input.attachAt = () => assert.fail('Phase refusal must precede attachment.');
  const expected = runPhaseDecision({ agent: input.opts.agent, phase: 'advise', continue: false }, input.runEnv.budgets);
  assertRefusal(await prepareLaunch(input), expected.refusal);
  assert.equal(fs.existsSync(input.resolution.root), false);
}));

test('returns the launcher scope refusal before attachment', () => withTempTree('prepare-scope-', async (dir) => {
  const pattern = 'missing-file.mjs';
  const input = buildFixture(dir, [`scope: ${pattern}`]);
  input.attachAt = () => assert.fail('Scope refusal must precede attachment.');
  assertRefusal(await prepareLaunch(input), scopeRefusal(validateScope(input.cwd, [pattern], [])));
  assert.equal(fs.existsSync(input.resolution.root), false);
}));

test('validates new scope after attachment on a first pass', () => withTempTree('prepare-new-scope-', async (dir) => {
  const input = buildFixture(dir, ['scope: .codex-conventions.md', 'scope new: order.md']);
  let attached = false;
  input.attachAt = () => {
    attached = true;
    return null;
  };
  assertRefusal(await prepareLaunch(input), scopeRefusal(validateNewScope(input.cwd, ['order.md'])));
  assert.equal(attached, true);
  assert.equal(fs.existsSync(input.resolution.root), false);
}));

test('returns the busy writer refusal before computing the run directory', () => withTempTree('prepare-busy-', async (dir) => {
  const input = buildFixture(dir, ['scope: order.md']);
  const repoRoot = execFileSync('git', ['-C', input.cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const projectRunsRoot = resolveProjectRunsDir(input.resolution.root, repoRoot, { create: false }).dir;
  const run = '2026-02-03_040506_other-order';
  const busyDir = path.join(projectRunsRoot, run);
  fs.mkdirSync(busyDir, { recursive: true });
  fs.writeFileSync(path.join(busyDir, 'status.json'), JSON.stringify({
    agent: 'codex-build', slug: 'other-order', order_id: 'other-order', repo: repoRoot,
    state: 'running', pid: process.pid, launcher_pid: process.pid, process_started_at: performance.timeOrigin,
  }), 'utf8');
  input.now = () => assert.fail('Busy refusal must precede directory stamping.');
  const text = preflightRefusal({ agent: input.opts.agent, projectRunsRoot, repoRoot });
  assert.ok(text);
  assertRefusal(await prepareLaunch(input), { text, action: 'run-in-progress', exit: EXIT.FAIL });
  assert.deepEqual(fs.readdirSync(projectRunsRoot), [run]);
  assert.deepEqual(fs.readdirSync(busyDir), ['status.json']);
}));

test('returns the launcher stale override refusal before attachment', () => withTempTree('prepare-retired-', async (dir) => {
  const input = fixture(dir);
  input.resolution.staleOverride = { root: input.resolution.root };
  input.resolution.homeRoot = path.join(dir, 'current-runs');
  input.attachAt = () => assert.fail('Stale runs root refusal must precede attachment.');
  assertRefusal(await prepareLaunch(input), {
    text: [staleOverrideRefusal(input.resolution), orderDiagnosticMessage('run-not-created')].join('\n'),
    action: 'runs-root-retired', exit: EXIT.FAIL,
  });
  assert.equal(fs.existsSync(input.resolution.root), false);
  assert.equal(fs.existsSync(input.resolution.homeRoot), false);
}));

test('returns the attachment refusal unchanged', () => withTempTree('prepare-attach-', async (dir) => {
  const input = fixture(dir);
  const result = { refusal: { text: 'Attach refused.', action: 'run-in-progress', exit: EXIT.FAIL } };
  input.attachAt = (target) => {
    assert.equal(target.orderId, SLUG);
    return result;
  };
  assert.equal(await prepareLaunch(input), result);
  assertRefusal(result, result.refusal);
  assert.equal(fs.existsSync(input.resolution.root), false);
}));

test('refuses configured model families until OW-094 B5', () => withTempTree('prepare-family-', async (dir) => {
  const input = fixture(dir);
  input.runEnv.models.scout = { family: 'fixture-family' };
  assertRefusal(await prepareLaunch(input), {
    text: 'Model-family roles cannot be launched through the Codex host until OW-094 B5 provides the shared resolver.',
    action: 'usage', exit: EXIT.USAGE,
  });
  assert.equal(fs.existsSync(input.resolution.root), false);
}));

test('OW-074 D3: preparation returns the same model-proof refusal as the pass gate', () => withTempTree('prepare-retry-', async (dir) => {
  const name = '2026-02-02_040506_prepare-launch';
  const input = fixture(dir, { fields: [`retry: ${name} — switched models`] });
  input.runEnv.models.scout = { model: 'recorded-model' };
  const repoRoot = execFileSync('git', ['-C', input.cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const projectRunsRoot = resolveProjectRunsDir(input.resolution.root, repoRoot, { create: false }).dir;
  const runDir = path.join(projectRunsRoot, name);
  fs.mkdirSync(runDir, { recursive: true });
  const files = {
    'status.json': JSON.stringify({
      repo: repoRoot, slug: SLUG, agent: 'codex-scout', phase: 'default', order_id: SLUG, state: 'finished',
    }),
    'meta.json': JSON.stringify({
      status: 'FAIL', stop_fact: { kind: 'capacity-then-silence', version: 1 }, profile: { model: 'recorded-model' },
    }),
  };
  for (const [file, body] of Object.entries(files)) fs.writeFileSync(path.join(runDir, file), body, 'utf8');
  const header = input.document.parsed;
  const opts = { ...input.opts, 'task-file': path.join(input.cwd, input.opts['task-file']) };
  const { task: taskText, settled } = settleTaskDocument({ opts, document: { ...input.document.taskDocument, header } });
  const decision = await passDecision({
    opts: { ...opts, ...settled, phase: 'default' }, taskText, header,
    projectRunsRoot, repoRoot, runEnv: input.runEnv, attachAt: input.attachAt,
  });
  assert.match(decision.refusal?.text, /failed model: recorded-model, next model: recorded-model/u);
  assertRefusal(await prepareLaunch(input), decision.refusal);
  assert.deepEqual(fs.readdirSync(projectRunsRoot), [name]);
  for (const [file, body] of Object.entries(files)) assert.equal(fs.readFileSync(path.join(runDir, file), 'utf8'), body);
}));

test('keeps effectful launch operations out of preparation', () => {
  const source = fs.readFileSync(new URL('../../src/home/lib/runner/prepare-launch.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /writeFileSync|mkdirSync|acquireOrderClaim|markAbandoned|probeSandbox|process\.exit|\bdie\s*\(/);
  assert.doesNotMatch(source, /codexAvailabilityRefusal|codexHomeRootRefusal|cleanupRetention|Date\.now|new Date\(\)/);
});
