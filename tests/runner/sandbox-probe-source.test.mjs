import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sandboxProbeForStatus } from '../../src/home/lib/runner/sandbox-probe-source.mjs';

test('live provenance preserves all probe evidence', () => {
  const result = {
    outcome: 'alive', reason: 'checked', attempts: [{ form: 'flagged', status: 0 }],
    witness: { status: 'observed', pythonutf8: '1', utf8_mode: 1 },
  };
  assert.deepEqual(sandboxProbeForStatus(result, 'live'), { ...result, source: 'live' });
  assert.equal(Object.hasOwn(result, 'source'), false);
});

test('record provenance keeps the original witness, time and folder with no invented attempts', () => {
  const witness = { status: 'observed', interpreter: 'fixture-python.exe', ms: 73 };
  const observedAt = '2026-12-01T10:03:00.123Z';
  const observation = { outcome: 'alive', witness, observedAt, runFolder: 'original-run', attempts: [{}] };
  assert.deepEqual(sandboxProbeForStatus(observation, 'record'), {
    outcome: 'alive', witness, source: 'record', observed_at: observedAt, observed_run: 'original-run',
  });
});
