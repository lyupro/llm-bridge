/** OW-149 D2: distinguish a sampled PID holder from a current identity observation. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  IDENTITY_ALIVE,
  IDENTITY_DEAD,
  IDENTITY_FOREIGN,
  IDENTITY_UNVERIFIED,
  LEGACY_START_GRACE_MS,
  PROCESS_START_TOLERANCE_MS,
  ownerDeparture,
  processIdentity,
} from '../src/home/lib/process-identity.mjs';
import { sampleProcessStarts } from '../src/home/lib/process-start-snapshot.mjs';

const pid = 42;
const recordedStart = Date.parse('2026-07-01T10:20:30.000Z');
const tolerance = PROCESS_START_TOLERANCE_MS;
const kill = () => {};
const running = { state: 'running', pid, process_started_at: recordedStart };
const finished = { ...running, state: 'finished', finished_at: recordedStart + 10_000 };
const owner = { pid, processStartedAt: recordedStart };

function listing(...starts) {
  const stdout = starts.map((start) => {
    const value = typeof start === 'number' ? new Date(start).toISOString().replace('Z', '0000Z') : start;
    return `${pid} ${value}\n`;
  }).join('');
  return sampleProcessStarts([pid], { platform: 'win32', run: () => ({ status: 0, stdout }) });
}

for (const [label, observations, storedExpected, currentExpected, currentFinishedExpected] of [
  ['earlier', [recordedStart - tolerance - 1], IDENTITY_UNVERIFIED, IDENTITY_FOREIGN, IDENTITY_UNVERIFIED],
  ['lower tolerance edge', [recordedStart - tolerance], IDENTITY_ALIVE, IDENTITY_ALIVE, IDENTITY_ALIVE],
  ['upper tolerance edge', [recordedStart + tolerance], IDENTITY_ALIVE, IDENTITY_ALIVE, IDENTITY_ALIVE],
  ['later', [recordedStart + tolerance + 1], IDENTITY_FOREIGN, IDENTITY_FOREIGN, IDENTITY_FOREIGN],
  ['missing', [], IDENTITY_UNVERIFIED, IDENTITY_UNVERIFIED, IDENTITY_UNVERIFIED],
  ['malformed', ['invalid'], IDENTITY_UNVERIFIED, IDENTITY_UNVERIFIED, IDENTITY_UNVERIFIED],
  ['conflicting', [recordedStart, recordedStart + 5_000], IDENTITY_UNVERIFIED, IDENTITY_UNVERIFIED, IDENTITY_UNVERIFIED],
]) {
  test(`stored and current identity with a ${label} start`, () => {
    const stored = listing(...observations);
    const current = () => observations.length > 1 ? observations : observations[0];
    for (const [probe, expected, finishedExpected] of [
      [stored, storedExpected, storedExpected],
      [current, currentExpected, currentFinishedExpected],
    ]) {
      assert.equal(processIdentity({ status: running, kill, probe }), expected, 'running record');
      assert.equal(processIdentity({ status: finished, finishedWorker: true, kill, probe }), finishedExpected, 'finished record');
      assert.equal(ownerDeparture({ ...owner, kill, probe }), expected, 'attempt owner');
    }
  });
}

test('a pre-handoff listing cannot release the worker before or after it registers its start', (t) => {
  const signal = t.mock.fn();
  const earlierHolder = recordedStart - tolerance - 1;
  const probe = listing(earlierHolder);
  const legacy = { state: 'running', pid, started_at: earlierHolder - LEGACY_START_GRACE_MS - 1 };
  for (const process_started_at of [null, '', recordedStart]) {
    assert.equal(processIdentity({
      status: { ...legacy, process_started_at }, kill: signal, probe,
    }), IDENTITY_UNVERIFIED);
  }
  assert.equal(processIdentity({ status: legacy, kill: signal, probe }), IDENTITY_FOREIGN);
  assert.equal(processIdentity({
    status: { ...legacy, process_started_at: null }, kill: signal, probe: () => earlierHolder,
  }), IDENTITY_FOREIGN);
  assert.deepEqual(signal.mock.calls.map(({ arguments: args }) => args), Array.from({ length: 5 }, () => [pid, 0]));
});

test('a stored start cannot keep an absent process alive', (t) => {
  const signal = t.mock.fn(() => {
    throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
  });
  const probe = listing(recordedStart);
  assert.equal(processIdentity({ status: { ...running, process_started_at: null }, kill: signal, probe }), IDENTITY_DEAD);
  assert.equal(processIdentity({ status: finished, finishedWorker: true, kill: signal, probe }), IDENTITY_DEAD);
  assert.equal(ownerDeparture({ ...owner, kill: signal, probe }), IDENTITY_DEAD);
  assert.deepEqual(signal.mock.calls.map(({ arguments: args }) => args), [[pid, 0], [pid, 0], [pid, 0]]);
});

test('a stored start after finished_at still proves reuse when the worker start is unknown', () => {
  const status = { ...finished, process_started_at: null };
  const options = { status, finishedWorker: true, kill };
  assert.equal(processIdentity({ ...options, probe: listing(status.finished_at + tolerance) }), IDENTITY_UNVERIFIED);
  assert.equal(processIdentity({ ...options, probe: listing(status.finished_at + tolerance + 1) }), IDENTITY_FOREIGN);
});

test('processStartProbe and commandRunner still treat an earlier current holder as foreign', () => {
  const start = recordedStart - tolerance - 1;
  const commandRunner = () => ({ status: 0, stdout: new Date(start).toISOString() });
  assert.equal(processIdentity({ status: running, kill, processStartProbe: () => start }), IDENTITY_FOREIGN);
  assert.equal(processIdentity({ status: running, kill, commandRunner }), IDENTITY_FOREIGN);
  assert.equal(ownerDeparture({ ...owner, kill, commandRunner }), IDENTITY_FOREIGN);
});
