/** OW-134b3c2: reuse changes sandbox startup, while every launch still goes through admission. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { launchRows } from '../../src/home/lib/meta/launch-rows.mjs';
import {
  ALIVE, READY, WINDOWS, assertRefused, assertStarted, fixture, folders, launch,
  launchWithIpc, launchedRun, readJson, takeCalls,
} from './sandbox-setup-launch-fixture.mjs';

const nextRepository = (tree, name) => ({ ...tree, ...tree.repository(name) });

function publish(tree) {
  const { runDir, status } = assertStarted(tree, launch(tree));
  assert.equal(status.sandbox_probe.witness.status, 'observed');
  assert.deepEqual(launchRows(runDir), []);
  assert.deepEqual(takeCalls(tree), [...READY, ...ALIVE]);
  const observations = Object.values(readJson(tree.record).positives.modes);
  assert.equal(observations.length, 1);
  const [observation] = observations;
  assert.equal(observation.runFolder, path.basename(runDir));
  assert.deepEqual(observation.witness, status.sandbox_probe.witness);
  return observation;
}

test('hits register new runs without a sandbox process and keep the original evidence and record bytes', WINDOWS, (t) => {
  const tree = fixture(t);
  const { observedAt, runFolder, witness } = publish(tree);
  const before = fs.readFileSync(tree.record);
  for (const name of ['second-order', 'third-order']) {
    const next = nextRepository(tree, name);
    const { runDir, status } = assertStarted(next, launch(next), 'record');
    assert.deepEqual(takeCalls(tree), READY);
    assert.deepEqual(status.sandbox_probe, {
      outcome: 'alive', source: 'record', observed_at: observedAt,
      observed_run: runFolder, witness,
    });
    assert.notEqual(path.basename(runDir), status.sandbox_probe.observed_run);
    assert.deepEqual(launchRows(runDir), [
      `Sandbox check reused from ${observedAt} by run ${runFolder}. Run llm-bridge doctor for a fresh check.`,
    ]);
    assert.deepEqual(fs.readFileSync(tree.record), before);
  }
});

for (const [description, options, change] of [
  ['a changed setup file', {}, (tree) => fs.writeFileSync(tree.setupMarker, '{"changed":true}\n', 'utf8')],
  ['another Codex version', { version: 'codex-cli 0.155.0' }],
  ['another role sandbox mode', { agent: 'codex-scout' }],
]) {
  test(`${description} gets a live check`, WINDOWS, (t) => {
    const tree = fixture(t);
    const original = publish(tree);
    change?.(tree);
    const next = nextRepository(tree, 'changed-order');
    const { runDir } = assertStarted(next, launch(next, options));
    assert.deepEqual(takeCalls(tree), [...READY, ...ALIVE]);
    const observations = Object.values(readJson(tree.record).positives.modes);
    assert.ok(observations.some(({ runFolder }) => runFolder === path.basename(runDir)));
    assert.equal(observations.some(({ runFolder }) => runFolder === original.runFolder), !change);
  });
}

for (const [scenario, sandboxCalls] of [
  ['dead', ['sandbox', 'sandbox', '--version']],
  ['inconclusive', ['sandbox']],
  ['no-witness', ALIVE],
]) {
  test(`a ${scenario} check is never reused`, WINDOWS, (t) => {
    const tree = fixture(t);
    const first = launch(tree, { scenario });
    if (scenario === 'dead') {
      assertRefused(first, 'sandbox-dead', /The Codex sandbox on this host cannot start a process/, 2);
      assert.deepEqual(folders(tree), []);
    } else {
      const { status } = launchedRun(tree, first);
      assert.equal(status.sandbox_probe.source, 'live');
      assert.equal(status.sandbox_probe.outcome, scenario === 'inconclusive' ? 'inconclusive' : 'alive');
      if (scenario === 'no-witness') assert.equal(Object.hasOwn(status.sandbox_probe, 'witness'), false);
    }
    assert.deepEqual(takeCalls(tree), [...READY, ...sandboxCalls]);
    assert.equal(readJson(tree.record).positives, null);
    const next = nextRepository(tree, 'next-order');
    assertStarted(next, launch(next));
    assert.deepEqual(takeCalls(tree), [...READY, ...ALIVE]);
  });
}

test('a busy writer refuses a hit without creating a folder or rewriting the record', WINDOWS, (t) => {
  const tree = fixture(t);
  publish(tree);
  const before = fs.readFileSync(tree.record);
  // The fake worker uses this live test process as its PID, so the first run still owns the repository.
  const names = folders(tree);
  const output = launch({ ...tree, orderId: 'busy-hit' }, { task: 'Check a different change in the fixture.' });
  assertRefused(output, 'run-in-progress', /already active for this repository/);
  assert.deepEqual(folders(tree), names);
  assert.deepEqual(takeCalls(tree), READY);
  assert.deepEqual(fs.readFileSync(tree.record), before);
});

test('parallel hits hold the same setup lock through registration', WINDOWS, async (t) => {
  const tree = fixture(t);
  publish(tree);
  const before = fs.readFileSync(tree.record);
  const first = nextRepository(tree, 'first-hit');
  const second = nextRepository(tree, 'second-hit');
  const holder = launchWithIpc(first, { holdRegistration: true });
  let contender;
  const stop = setTimeout(() => {
    holder.child.kill();
    contender?.child.kill();
  }, 20_000);
  try {
    assert.equal(await holder.message, 'registering');
    assert.deepEqual(takeCalls(tree), READY);
    contender = launchWithIpc(second, { observeContention: true });
    // The contender's first lock attempt failed while the holder was already in admission.
    assert.equal(await contender.message, 'setup-contended');
    assert.deepEqual(folders(second), []);
    assert.deepEqual(takeCalls(tree), READY);
    holder.child.send('proceed');
    const [firstResult, secondResult] = await Promise.all([holder.done, contender.done]);
    assertStarted(first, firstResult, 'record');
    assertStarted(second, secondResult, 'record');
    assert.deepEqual(takeCalls(tree), []);
    assert.deepEqual(fs.readFileSync(tree.record), before);
  } finally {
    clearTimeout(stop);
    for (const run of [holder, contender].filter(Boolean)) {
      if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill();
      await run.done;
    }
  }
});
