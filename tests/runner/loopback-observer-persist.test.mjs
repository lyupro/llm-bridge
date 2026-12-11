/** Guards the allowlist of the loopback observer's persistable form against model-authored call text (Plan_85 D45). */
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
