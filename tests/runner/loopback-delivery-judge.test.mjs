/** Verifies shared loopback delivery linkage, refusal precedence, and probe record privacy with synthetic observations. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { judgeProbe, PROBE_COMMAND } from '../../scripts/release-check/subscription-loopback-analysis.mjs';
import { judgeDirectDeliveries } from '../../src/home/lib/runner/loopback-delivery-judge.mjs';

const request = (seq, overrides) => ({
  seq, phase: 'request', method: 'POST', path: '/responses', bodyBytes: 512, contentEncoding: 'identity',
  decoded: { ok: true, reason: null }, previousResponseId: false, items: [], calls: [], itemTypes: {}, ...overrides,
});
const response = (seq, overrides) => ({ seq, phase: 'response', upstreamStatus: 200, completed: true, ...overrides });

function delivery(key, command) {
  const bytes = Buffer.from(`synthetic secret ${key} payload\n`, 'utf8');
  const callId = `synthetic-secret-${key}-call-id`;
  const call = { callId, name: 'exec_command', args: { cmd: command } };
  const witness = { bytes, command, status: 'completed', exitCode: 0 };
  const item = {
    callId,
    shape: 'string',
    bytes: Buffer.concat([Buffer.from('Wall time: 0.1 seconds\nProcess exited with code 0\nOutput:\n', 'utf8'), bytes]),
  };
  const obligation = {
    key,
    matchesCall: ({ name, args }) => name === call.name && args?.cmd === command,
    matchesWitness: (candidate) => candidate.command === command,
    witnesses: [witness],
  };
  return { call, witness, item, obligation };
}

const first = delivery('first', 'read alpha');
const second = delivery('second', 'read beta');
const callRequest = request(1, { calls: [first.call, second.call], itemTypes: { function_call: 2 } });
const firstCarrier = request(2, { items: [first.item], itemTypes: { function_call_output: 1 } });
const secondCarrier = request(3, { items: [second.item], itemTypes: { function_call_output: 1 } });
const judge = (overrides = {}) => judgeDirectDeliveries({
  observations: [callRequest, firstCarrier, secondCarrier, response(2), response(3)],
  obligations: [first.obligation, second.obligation],
  turnCompleted: true, codexExit: 0, timedOut: false, ...overrides,
});

test('joins both obligations and emits their evidence in obligation order', () => {
  const result = judge();
  assert.equal(result.outcome, 'pass');
  assert.equal(result.reason, 'direct-result-joined');
  assert.deepEqual(result.deliveries.map(({ key, callId, continuation, headerLines, payloadMatch }) =>
    [key, callId, continuation.seq, headerLines, payloadMatch]), [
    ['first', first.call.callId, 2, 2, true],
    ['second', second.call.callId, 3, 2, true],
  ]);
});

test('names the second obligation when its direct result is missing', () => {
  const result = judge({ observations: [callRequest, firstCarrier, response(2)] });
  assert.equal(result.outcome, 'fail');
  assert.equal(result.reason, 'result-missing');
  assert.equal(result.key, 'second');
  assert.deepEqual(result.deliveries.map(({ outcome }) => outcome), ['pass', 'fail']);
});

test('uses the first failing obligation even when a later obligation is inconclusive', () => {
  const secondWithExtraWitness = { ...second.obligation, witnesses: [second.witness, second.witness] };
  const result = judge({
    observations: [callRequest, secondCarrier, response(3)],
    obligations: [first.obligation, secondWithExtraWitness],
  });
  assert.equal(result.outcome, 'fail');
  assert.equal(result.reason, 'result-missing');
  assert.equal(result.key, 'first');
  assert.deepEqual(result.deliveries.map(({ reason }) => reason), ['result-missing', 'ambiguous-witnesses']);
});

test('refuses to assign one call ID to two obligations', () => {
  const result = judge({ obligations: [first.obligation, { ...first.obligation, key: 'other' }] });
  assert.equal(result.outcome, 'inconclusive');
  assert.equal(result.reason, 'ambiguous-calls');
  assert.equal(result.key, 'other');
});

test('uses the first non-auxiliary carrier even when a later replay completed', () => {
  const replay = request(4, { items: [first.item] });
  const auxiliary = request(0, { items: [first.item], auxiliary: true });
  const result = judge({ observations: [
    callRequest, replay, response(4), auxiliary, response(0), secondCarrier, response(3),
    firstCarrier, response(2, { completed: false }),
  ] });
  assert.equal(result.reason, 'continuation-incomplete');
  assert.equal(result.outcome, 'fail');
  assert.equal(result.key, 'first');
  assert.equal(result.deliveries[0].continuation, firstCarrier);
});

test('rejects duplicate response sequences before joining', () => {
  const result = judge({ observations: [callRequest, firstCarrier, response(2), response(2, { completed: false })] });
  assert.equal(result.outcome, 'inconclusive');
  assert.equal(result.reason, 'ambiguous-responses');
  assert.deepEqual(result.deliveries, []);
});

test('reports pre-checks in probe order when multiple refusals apply', () => {
  const websocket = request(4, { decoded: { ok: false, reason: 'websocket-refused' } });
  const invalid = request(5, { decoded: { ok: false, reason: 'json-invalid' } });
  const previous = request(6, { previousResponseId: true });
  // D45 preserves each earlier refusal while the later causes are still present.
  for (const [reason, observations, timedOut, codexExit] of [
    ['timeout', [websocket, invalid, previous], true, 1],
    ['websocket-refused', [invalid, websocket, previous], false, 1],
    ['decode-failed', [invalid, previous], false, 1],
    ['previous-response-id', [previous], false, 1],
    ['codex-exit', [], false, 1],
    ['turn-incomplete', [], false, 0],
  ]) {
    const result = judge({ observations, timedOut, codexExit, turnCompleted: false });
    assert.equal(result.outcome, 'fail', reason);
    assert.equal(result.reason, reason);
    assert.deepEqual(result.deliveries, []);
  }
});

test('serializes the probe record without raw request or witness evidence', () => {
  const probe = delivery('probe', PROBE_COMMAND);
  const secretBody = 'synthetic secret request body';
  const result = judgeProbe({
    observations: [
      request(1, { calls: [probe.call], body: secretBody }),
      request(2, { items: [probe.item], body: secretBody }),
      response(2),
    ],
    witnesses: [probe.witness], turnCompleted: true, codexExit: 0, timedOut: false,
  });
  assert.equal(result.outcome, 'pass');
  const { bytes, sha256 } = result.witness.commands[0];
  assert.equal(bytes, probe.witness.bytes.length);
  assert.equal(sha256, createHash('sha256').update(probe.witness.bytes).digest('hex'));
  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /synthetic[- ]secret/);
  assert.ok(!serialized.includes(PROBE_COMMAND));
});
