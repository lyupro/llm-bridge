/** OW-098 D24 keeps operator-stop evidence tied to the first stop trigger and the subsequent child exit. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStopObservation } from '../../src/home/lib/runner/stop-record.mjs';
import { validateOperatorStop } from '../../src/home/lib/runner/worker-accepted-stop.mjs';

const acceptedAt = '2026-12-05T19:35:00.000Z';
const request = { requestId: 'da23cedd-6587-4a43-9957-a7fe233ddb09', acceptedAt };
const kill = { method: 'taskkill', status: 0, error: null };
const failedKill = { method: 'kill', status: null, error: 'taskkill failed' };

for (const trigger of ['deadline', 'exit']) {
  test(`${trigger} prevents a later operator acceptance`, () => {
    const stop = createStopObservation(true);
    if (trigger === 'exit') stop.exit(4, null);
    else assert.equal(stop.observe(trigger), true);
    assert.equal(stop.acceptOperatorStop(request), false);
    assert.equal(stop.observe('stream-error'), false);
    stop.kill(kill);
    if (trigger === 'deadline') stop.exit(null, 'SIGKILL');
    assert.equal(stop.operatorStopFacts(), null);
    assert.equal(stop.snapshot(true, 10).trigger, trigger);
  });
}

test('operator acceptance wins once and uses the actual later exit observation time', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(acceptedAt) });
  const stop = createStopObservation(true);
  assert.equal(stop.acceptOperatorStop(request), true);
  assert.equal(stop.acceptOperatorStop({ ...request, requestId: 'c0e8ab00-09df-4d97-a9fe-65d9782f9036' }), false);
  assert.equal(stop.observe('deadline'), false);
  stop.kill(kill);
  t.mock.timers.tick(17);
  stop.exit(null, 'SIGTERM');
  t.mock.timers.tick(1000);

  const facts = stop.operatorStopFacts();
  assert.equal(validateOperatorStop(facts), true);
  assert.deepEqual(facts, {
    ...request, kill, childExit: { code: null, signal: 'SIGTERM', observedAt: '2026-12-05T19:35:00.017Z' },
  });
  const snapshot = stop.snapshot(true, 1017);
  assert.equal(snapshot.trigger, 'operator-request');
  assert.equal(snapshot.stopped_at, acceptedAt);
  assert.equal(snapshot.signal, 'SIGTERM');
});

test('operator facts require an accepted request, a subsequent kill, and an observed exit', () => {
  const ordinary = createStopObservation(true);
  ordinary.observe('operator-request');
  ordinary.kill(kill);
  ordinary.exit(0, null);
  assert.equal(ordinary.operatorStopFacts(), null);

  const noExit = createStopObservation(true);
  noExit.acceptOperatorStop(request);
  noExit.kill(kill);
  assert.equal(noExit.operatorStopFacts(), null);

  const selfExit = createStopObservation(true);
  selfExit.acceptOperatorStop(request);
  selfExit.exit(0, null);
  assert.equal(selfExit.operatorStopFacts(), null);
  selfExit.kill(kill);
  assert.equal(selfExit.operatorStopFacts(), null);

  const earlyKill = createStopObservation(true);
  earlyKill.kill(kill);
  earlyKill.acceptOperatorStop(request);
  earlyKill.exit(0, null);
  assert.equal(earlyKill.operatorStopFacts(), null);
});

test('ordinary snapshots match the pre-D24 observation at HEAD 74ae22e', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(acceptedAt) });
  const error = new Error('spawn refused');
  // These sequences cover the empty, exit-first, error-first and deadline paths from stop-record.test.mjs.
  const scenarios = [
    [[], [null, null, null, null, null, false, 'unverified']],
    [[['exit', 7, null]], ['exit', acceptedAt, null, 7, null, true, 'exited']],
    [[['exit', 0, null], ['observe', 'stream-error', error], ['kill', failedKill]],
      ['exit', acceptedAt, null, 0, null, true, 'exited']],
    [[['observe', 'spawn-error', error]], ['spawn-error', acceptedAt, 'spawn refused', null, null, false, 'unverified']],
    [[['observe', 'deadline'], ['kill', kill]], ['deadline', acceptedAt, null, null, null, false, 'unverified']],
    [[['observe', 'deadline'], ['kill', kill], ['exit', null, 'SIGKILL']],
      ['deadline', acceptedAt, null, null, 'SIGKILL', true, 'stopped']],
    [[['observe', 'deadline'], ['kill', failedKill], ['exit', 9, null]],
      ['deadline', acceptedAt, null, 9, null, true, 'unverified']],
  ];
  for (const onWindows of [true, false]) {
    for (const [events, expected] of scenarios) {
      const stop = createStopObservation(onWindows);
      for (const [method, ...args] of events) stop[method](...args);
      const [trigger, stopped_at, process_error, exit_code, signal, child_exit_observed, state] = expected;
      const lastKill = events.find(([method]) => method === 'kill')?.[1];
      assert.deepEqual(stop.snapshot(true, 10), {
        trigger, stopped_at, process_error, exit_code, signal, stdio_drained: true, elapsed_ms: 10,
        tree_stop: {
          requested: Boolean(lastKill), method: lastKill?.method ?? null, status: lastKill?.status ?? null,
          error: lastKill?.error ?? null, child_exit_observed,
          state: !onWindows && trigger === 'deadline' && child_exit_observed ? 'stopped' : state,
        },
      });
      assert.equal(stop.operatorStopFacts(), null);
    }
  }
});
