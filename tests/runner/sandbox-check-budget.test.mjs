/** OW-150 D2: the next sandbox subprocess must fit before it can start. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { probeSandbox, SANDBOX_PROBE_MARKER } from '../../src/home/lib/runner/sandbox-probe.mjs';
import { SANDBOX_SETUP_COOLDOWN_MS } from '../../src/home/lib/runner/sandbox-setup-record.mjs';
import { startStartupDeadline } from '../../src/home/lib/runner/startup-timing.mjs';
import { withTempTree } from '../temp-tree.mjs';
import {
  ALIVE, READY, WINDOWS, assertRefused, assertStarted, fixture, folders, launch, readJson, takeCalls,
} from './sandbox-setup-launch-fixture.mjs';

const closed = { status: 1, completion: 'closed' };
const alive = { status: 0, stdout: SANDBOX_PROBE_MARKER, completion: 'closed' };
const version = { status: 0, stdout: 'codex-cli fixture', completion: 'closed' };
const witness = { status: 0, stdout: 'llm-bridge-sandbox-pythonutf8=1\n1\nfixture-python.exe', completion: 'closed' };
const attemptTimeoutMs = 25_000;

async function probeWithClock({ budgetMs, steps }) {
  return withTempTree('sandbox-check-budget-', async (repo) => {
    let time = 0;
    const calls = [];
    const remaining = [];
    const clock = startStartupDeadline({ inheritedMs: budgetMs, clock: () => time });
    const result = await probeSandbox({
      agent: 'codex-build', repo, codexHome: repo, platform: 'win32',
      codex: { executable: path.join(repo, 'codex.cmd') },
      timeoutMs: attemptTimeoutMs,
      deadline: budgetMs === undefined ? undefined : {
        remaining() {
          const value = clock.remaining();
          remaining.push(value);
          return value;
        },
      },
      run(_command, args, { timeout }) {
        const command = args.join(' ');
        const form = command.includes('--version') ? 'version'
          : command.includes('powershell.exe') ? 'witness'
            : command.includes('sandbox_mode=') ? 'flagged' : 'control';
        calls.push([form, timeout]);
        const step = steps[form];
        assert.ok(step, `unexpected ${form} process`);
        time += step.elapsedMs;
        return step.reply;
      },
    });
    return { result, calls, remaining };
  });
}

for (const { next, budgetMs, forms, remainingMs } of [
  { next: 'control', budgetMs: 61_999, forms: ['flagged'], remainingMs: [41_999] },
  { next: 'version', budgetMs: 62_000, forms: ['flagged', 'control'], remainingMs: [42_000, 41_999] },
]) {
  test(`the probe runs out of time before ${next} and starts nothing else`, async () => {
    const { result, calls, remaining } = await probeWithClock({
      budgetMs,
      steps: {
        flagged: { reply: closed, elapsedMs: 20_000 },
        ...(next === 'version' && { control: { reply: closed, elapsedMs: 1 } }),
      },
    });
    assert.deepEqual(remaining, remainingMs);
    assert.deepEqual(calls, forms.map((form) => [form, attemptTimeoutMs]));
    assert.deepEqual(result.attempts.map(({ form, completion }) => [form, completion]),
      forms.map((form) => [form, 'closed']));
    assert.equal(result.outcome, 'budget-exhausted');
    assert.match(result.reason, new RegExp(`ran out of time before the ${next} probe`));
    assert.equal(Object.hasOwn(result, 'diagnosis'), false);
  });
}

test('a version attempt can start with exactly its timeout and cleanup left', async () => {
  const { result, calls, remaining } = await probeWithClock({
    budgetMs: 62_001,
    steps: {
      flagged: { reply: closed, elapsedMs: 20_000 },
      control: { reply: closed, elapsedMs: 1 },
      version: { reply: version, elapsedMs: 0 },
    },
  });
  assert.deepEqual(remaining, [42_001, 42_000]);
  assert.deepEqual(calls, ['flagged', 'control', 'version'].map((form) => [form, attemptTimeoutMs]));
  assert.equal(result.outcome, 'dead');
});

for (const [budgetMs, expectedRemaining, hasWitness] of [
  [51_999, [31_999], false],
  [52_000, [32_000], true],
  [undefined, [], true],
]) {
  test(`the witness ${hasWitness ? 'runs' : 'is omitted'} with startup budget ${budgetMs}`, async () => {
    const { result, calls, remaining } = await probeWithClock({
      budgetMs,
      steps: {
        flagged: { reply: alive, elapsedMs: budgetMs === undefined ? 115_000 : 20_000 },
        ...(hasWitness && { witness: { reply: witness, elapsedMs: 0 } }),
      },
    });
    assert.deepEqual(remaining, expectedRemaining);
    assert.deepEqual(calls, [['flagged', attemptTimeoutMs], ...(hasWitness ? [['witness', 15_000]] : [])]);
    assert.equal(result.outcome, 'alive');
    assert.equal(Object.hasOwn(result, 'witness'), hasWitness);
    if (hasWitness) assert.equal(result.witness.status, 'observed');
  });
}

test('with no deadline the failed probes still run through the version check', async () => {
  const { result, calls, remaining } = await probeWithClock({
    steps: {
      flagged: { reply: closed, elapsedMs: 115_000 },
      control: { reply: closed, elapsedMs: 115_000 },
      version: { reply: version, elapsedMs: 0 },
    },
  });
  assert.deepEqual(remaining, []);
  assert.deepEqual(calls, ['flagged', 'control', 'version'].map((form) => [form, attemptTimeoutMs]));
  assert.equal(result.outcome, 'dead');
});

test('a cold launch with too little time after taking the lock leaves no pending record or run', WINDOWS, (t) => {
  const tree = fixture(t);
  const refused = launch(tree, { setupElapsedSteps: [70_000] });
  assertRefused(refused, 'sandbox-setup-deferred', /ran out of time for sandbox admission/);
  assert.match(refused.stderr, /Repeating the same order is safe and costs nothing/);
  assert.deepEqual(takeCalls(tree), READY);
  assert.deepEqual(folders(tree), []);
  assert.equal(fs.existsSync(tree.recordRoot), false);
  assertStarted(tree, launch(tree));
  assert.deepEqual(takeCalls(tree), [...READY, ...ALIVE]);
});

test('a clean attempt that uses up the budget leaves the next launch free to check immediately', WINDOWS, (t) => {
  const tree = fixture(t);
  const refused = launch(tree, { scenario: 'dead', probeElapsedMs: 70_000 });
  assertRefused(refused, 'sandbox-setup-deferred', /ran out of time before the control probe/);
  assert.match(refused.stderr, /Repeating the same order is safe and costs nothing/);
  assert.deepEqual(takeCalls(tree), [...READY, 'sandbox']);
  assert.deepEqual(folders(tree), []);
  const ready = readJson(tree.record);
  assert.equal(ready.state, 'ready');
  assert.equal(ready.positives, null);
  assertStarted(tree, launch(tree));
  assert.deepEqual(takeCalls(tree), [...READY, ...ALIVE]);
});

test('a launch without time for a witness starts and leaves no reusable evidence', WINDOWS, (t) => {
  const tree = fixture(t);
  const { status } = assertStarted(tree, launch(tree, { probeElapsedMs: 84_000 }));
  assert.equal(Object.hasOwn(status.sandbox_probe, 'witness'), false);
  assert.deepEqual(takeCalls(tree), [...READY, 'sandbox']);
  assert.equal(readJson(tree.record).positives, null);
  const next = { ...tree, ...tree.repository('after-missing-witness') };
  assertStarted(next, launch(next));
  assert.deepEqual(takeCalls(tree), [...READY, ...ALIVE]);
});

test('a real interruption still imposes the full pause even when no further attempt fits', WINDOWS, (t) => {
  const tree = fixture(t);
  const refused = launch(tree, { scenario: 'timeout', setupElapsedSteps: [66_000] });
  assertRefused(refused, 'sandbox-setup-deferred', /This sandbox check did not finish cleanly/);
  assert.deepEqual(takeCalls(tree), [...READY, 'sandbox']);
  assert.deepEqual(folders(tree), []);
  const cooldown = readJson(tree.record);
  assert.equal(cooldown.state, 'cooldown');
  assert.equal(cooldown.cooldownReason, 'interrupted');
  assert.equal(Date.parse(cooldown.retryAt) - Date.parse(cooldown.at), SANDBOX_SETUP_COOLDOWN_MS);
});
