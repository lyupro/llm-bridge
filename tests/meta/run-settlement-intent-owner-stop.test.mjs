/** Guards OW-098 7.4g7d (D24) worker stop evidence and v1 byte compatibility. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildSettlementIntent, buildSettlementIntentV1, INTENT_PROOF_KIND,
  parseSettlementIntentBytes, readSettlementIntent, SETTLEMENT_INTENT_FILE,
  SETTLEMENT_INTENT_VERSION_OWNER_STOP, settlementIntentBytes, validateSettlementIntent, validateSettlementIntentV1,
} from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const requestId = 'e3c2a8c1-f14e-4be6-b805-1fa290b82453';
const finishedAt = '2026-12-06T18:20:00.000Z';

function ownerStopFacts() {
  return {
    close: {
      reply: null,
      recoveryDecision: { reason: null, childRunId: null, disposition: 'not_applicable' },
      endCauseReason: 'not_proven',
      endCause: null,
      finishedAt,
    },
    statusPatch: { state: 'failed', status: 'FAIL', finished_at: finishedAt, details: { stopped: true } },
    verdict: { status: 'FAIL', finished_at: finishedAt, details: [{ stopped: true }] },
    proof: {
      childExit: { observedAt: finishedAt, signal: 'SIGTERM', code: null },
      kill: { error: null, status: 0, method: 'signal' },
      acceptedAt: '2026-12-06T19:19:59.000+01:00',
      ownerGeneration: 2,
      ownerProcessStartedAt: Date.parse('2026-12-06T18:00:00.000Z'),
      ownerPid: 123,
      ownerRole: 'worker',
      requestId,
      kind: 'owner_stop_observed',
    },
    ownerGeneration: 2,
    runId,
    version: 2,
  };
}

test('builds a frozen v2 copy in field order and round-trips the same bytes', () => {
  const facts = ownerStopFacts();
  const record = buildSettlementIntent(facts);
  assert.equal(SETTLEMENT_INTENT_VERSION_OWNER_STOP, 2);
  assert.equal(INTENT_PROOF_KIND.owner_stop_observed, 'owner_stop_observed');
  assert.equal(validateSettlementIntent(facts), true);
  assert.deepEqual(record, facts);
  assert.deepEqual(Object.keys(record), ['version', 'runId', 'ownerGeneration', 'proof', 'verdict', 'statusPatch', 'close']);
  assert.deepEqual(Object.keys(record.proof), [
    'kind', 'requestId', 'ownerRole', 'ownerPid', 'ownerProcessStartedAt', 'ownerGeneration', 'acceptedAt', 'kill', 'childExit',
  ]);
  assert.deepEqual(Object.keys(record.proof.kill), ['method', 'status', 'error']);
  assert.deepEqual(Object.keys(record.proof.childExit), ['code', 'signal', 'observedAt']);
  assert.deepEqual(Object.keys(record.close), ['finishedAt', 'endCause', 'endCauseReason', 'recoveryDecision', 'reply']);
  assert.deepEqual(Object.keys(record.close.recoveryDecision), ['disposition', 'childRunId', 'reason']);

  const bytes = settlementIntentBytes(record);
  const parsed = parseSettlementIntentBytes(bytes);
  assert.deepEqual(parsed, record);
  assert.deepEqual(settlementIntentBytes(parsed), bytes);
  for (const value of [record, parsed]) {
    for (const part of [value, value.proof, value.proof.kill, value.proof.childExit, value.close, value.close.recoveryDecision,
      value.verdict, value.verdict.details, value.verdict.details[0], value.statusPatch, value.statusPatch.details]) {
      assert.ok(Object.isFrozen(part));
    }
  }
  facts.proof.kill.status = 1;
  facts.proof.childExit.signal = null;
  assert.deepEqual(record, ownerStopFacts());
});

test('the reader returns the frozen v2 record and the original file bytes', () =>
  withTempTree('settlement-intent-owner-stop-', (runDir) => {
    const bytes = Buffer.from(` ${JSON.stringify(ownerStopFacts())}\r\n`, 'utf8');
    fs.writeFileSync(path.join(runDir, SETTLEMENT_INTENT_FILE), bytes);
    const result = readSettlementIntent(runDir);
    assert.deepEqual(result, { kind: 'present', value: ownerStopFacts(), bytes });
    assert.ok(Object.isFrozen(result.value.proof.childExit));
  }));

test('accepts each kill method and the nullable kill and child exit fields', () => {
  for (const method of ['signal', 'kill', 'taskkill']) {
    const facts = ownerStopFacts();
    facts.proof.kill = { method, status: null, error: 'request failed' };
    facts.proof.childExit = { code: 1, signal: null, observedAt: '2026-12-06T19:20:00+01:00' };
    assert.equal(validateSettlementIntent(facts), true);
  }
});

for (const [fieldPath, invalid, expectedField = fieldPath] of [
  ['runId', 'invalid'],
  ['ownerGeneration', 0],
  ['ownerGeneration', 1.5],
  ['proof.kind', 'manual_stop'],
  ['proof.requestId', 'invalid'],
  ['proof.ownerRole', 'launcher'],
  ['proof.ownerPid', 0],
  ['proof.ownerPid', 1.5],
  ['proof.ownerPid', 0x80000000],
  ['proof.ownerProcessStartedAt', 0],
  ['proof.ownerProcessStartedAt', Infinity],
  ['proof.ownerProcessStartedAt', '1765044000000'],
  ['proof.ownerGeneration', 1],
  ['proof.acceptedAt', 'invalid'],
  ['proof.acceptedAt', '2026-12-06T18:20:01.000Z'],
  ['proof.kill', []],
  ['proof.kill.method', 'unknown'],
  ['proof.kill.status', 1.5],
  ['proof.kill.error', false],
  ['proof.childExit', Object.assign(Object.create({}), ownerStopFacts().proof.childExit)],
  ['proof.childExit.code', '1'],
  ['proof.childExit.signal', 9],
  ['proof.childExit.observedAt', 'invalid'],
  ['proof.childExit.observedAt', '2026-12-06T17:20:01-01:00'],
  ['proof.childExit.observedAt', '2026-12-06T18:20:00.0001Z'],
  ['verdict.status', 'OK'],
  ['verdict.finished_at', 'invalid'],
  ['statusPatch.state', ''],
  ['statusPatch.status', 'OK'],
  ['statusPatch.finished_at', '2026-12-06T18:20:01.000Z'],
  ['close.finishedAt', '2026-12-06T18:20:01.000Z'],
  ['close.endCause', 'manual_stop', 'endCause'],
  ['close.endCauseReason', null, 'endCauseReason'],
  ['close.recoveryDecision', { disposition: 'reserved', childRunId: requestId, reason: null },
    'recoveryDecision.disposition'],
  ['close.recoveryDecision.childRunId', requestId, 'recoveryDecision.childRunId'],
  ['close.recoveryDecision.reason', 'retry', 'recoveryDecision.reason'],
  ['close.reply', 42],
  ['version', 3],
]) {
  test(`rejects invalid ${fieldPath} (${String(invalid)})`, () => {
    const facts = ownerStopFacts();
    const route = fieldPath.split('.');
    const field = route.pop();
    route.reduce((object, key) => object[key], facts)[field] = invalid;
    assert.throws(() => validateSettlementIntent(facts), {
      name: 'TypeError',
      message: new RegExp(`^${expectedField.replaceAll('.', '\\.')} `),
    });
  });
}

test('requires exactly the declared keys in v2 proof and its nested objects', () => {
  for (const getObject of [(facts) => facts.proof, (facts) => facts.proof.kill, (facts) => facts.proof.childExit]) {
    for (const key of Object.keys(getObject(ownerStopFacts()))) {
      const facts = ownerStopFacts();
      delete getObject(facts)[key];
      assert.throws(() => buildSettlementIntent(facts), new RegExp(`\\.${key} is required`));
    }
    const facts = ownerStopFacts();
    getObject(facts).extra = null;
    assert.throws(() => buildSettlementIntent(facts), /\.extra is not allowed/);
  }
});

const ownerGoneBytes = Buffer.from(`{
  "version": 1,
  "runId": "${runId}",
  "ownerGeneration": 2,
  "proof": {
    "kind": "owner_gone",
    "ownerRole": "worker",
    "ownerPid": 123,
    "ownerGeneration": 1,
    "identity": "dead"
  },
  "verdict": {
    "status": "FAIL",
    "finished_at": "${finishedAt}"
  },
  "statusPatch": {
    "state": "abandoned",
    "status": "FAIL",
    "finished_at": "${finishedAt}"
  },
  "close": {
    "finishedAt": "${finishedAt}",
    "endCause": "abandoned",
    "endCauseReason": null,
    "recoveryDecision": {
      "disposition": "not_applicable",
      "childRunId": null,
      "reason": null
    },
    "reply": "FAIL — owner gone"
  }
}
`, 'utf8');

test('rejects both version/proof mismatches at codec entry points', () => {
  for (const facts of [
    { ...JSON.parse(ownerGoneBytes.toString('utf8')), version: 2 },
    { ...ownerStopFacts(), version: 1 },
  ]) {
    for (const codec of [validateSettlementIntent, buildSettlementIntent, settlementIntentBytes]) {
      assert.throws(() => codec(facts), /^TypeError: proof\.kind /);
    }
    const bytes = Buffer.from(JSON.stringify(facts), 'utf8');
    assert.throws(() => parseSettlementIntentBytes(bytes), /^TypeError: proof\.kind /);
  }
  assert.throws(() => validateSettlementIntentV1(ownerStopFacts()), /version must be 1/);
  assert.throws(() => buildSettlementIntentV1(ownerStopFacts()), /version must be 1/);
});

test('continues to validate and serialize the original v1 owner_gone bytes', () => {
  const facts = JSON.parse(ownerGoneBytes.toString('utf8'));
  const parsed = parseSettlementIntentBytes(ownerGoneBytes);
  assert.equal(validateSettlementIntent(facts), true);
  assert.equal(validateSettlementIntentV1(facts), true);
  assert.deepEqual(parsed, facts);
  for (const record of [buildSettlementIntent(facts), buildSettlementIntentV1(facts), parsed]) {
    assert.deepEqual(settlementIntentBytes(record), ownerGoneBytes);
  }
});
