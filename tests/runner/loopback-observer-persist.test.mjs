/** Guards the observer's persistence boundary for call text and response diagnostics (Plan_85 D45, D48, and D49). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { persistableObservation } from '../../src/home/lib/runner/loopback-observer.mjs';

test('counts model-authored tool names and argument keys outside the allowlist without storing them', () => {
  const observation = {
    seq: 1, method: 'POST', path: '/responses', items: [],
    calls: [
      { callId: 'call-SYNTHETIC-1', name: 'SYNTHETIC-TOOL-NAME', args: { 'SYNTHETIC-KEY': 1, cmd: 'SYNTHETIC-VALUE' } },
      { callId: 'call-SYNTHETIC-2', name: 'exec_command', args: null, argsReason: 'arguments-invalid' },
    ],
  };
  const persisted = persistableObservation(observation);
  assert.deepEqual(persisted.calls, [
    { name: 'other', argsKeys: ['cmd'], otherArgsKeys: 1 },
    { name: 'exec_command', argsKeys: [], otherArgsKeys: 0 },
  ]);
  assert.equal(JSON.stringify(persisted).includes('SYNTHETIC-'), false);
});

test('persists only allowlisted D48 diagnostic keys and values', () => {
  const inspection = {
    coding: 'gzip', media: 'sse', contentTypeClass: 'application/json', wireBytes: 150, ackedBytes: 100, frames: 2,
    oversizedFrames: 0, rejectedFrames: 1, recognized: true, writeStateAtClose: 'pending', inspection: 'ok',
  };
  assert.deepEqual(persistableObservation({
    seq: 2, phase: 'response', inspection: {
      ...inspection, headers: { authorization: 'SYNTHETIC-HEADER' }, body: 'SYNTHETIC-BODY',
      id: 'SYNTHETIC-ID', error: new Error('SYNTHETIC-ERROR'),
    },
  }), { seq: 2, phase: 'response', inspection });
  assert.deepEqual(persistableObservation({
    inspection: {
      coding: 'SYNTHETIC-CODING', media: 'SYNTHETIC-MEDIA', wireBytes: 'SYNTHETIC-SIZE',
      ackedBytes: Infinity, frames: -1, oversizedFrames: 0.5, rejectedFrames: {},
      recognized: 1, writeStateAtClose: 'SYNTHETIC-STATE', inspection: 'SYNTHETIC-REASON',
      contentTypeClass: 'application/json; private=SYNTHETIC-CONTENT-TYPE',
    },
  }), { inspection: {} });
});
