/** Guards OW-098 D22's frozen close outcome, proof and read outcomes. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildSettlementIntentV1, INTENT_PROOF_KIND, parseSettlementIntentBytes, readSettlementIntent,
  SETTLEMENT_INTENT_FILE, SETTLEMENT_INTENT_VERSION, settlementIntentBytes, validateSettlementIntentV1,
} from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const finishedAt = '2026-12-05T18:20:00.000Z';
const later = '2026-12-05T18:20:01.000Z';

function intentFacts() {
  return {
    close: {
      reply: 'FAIL — propriétaire absent\r\n',
      recoveryDecision: { reason: null, childRunId: null, disposition: 'not_applicable' },
      endCauseReason: null,
      endCause: 'abandoned',
      finishedAt,
    },
    statusPatch: { state: 'abandoned', status: 'FAIL', finished_at: finishedAt, details: { reason: 'owner gone' } },
    verdict: { status: 'FAIL', finished_at: finishedAt, details: [{ reason: 'owner gone' }] },
    proof: { identity: 'dead', ownerGeneration: 1, ownerPid: 123, ownerRole: 'worker', kind: 'owner_gone' },
    ownerGeneration: 2,
    runId,
    version: 1,
  };
}

test('builds a frozen deep copy in v1 field order and round-trips UTF-8 bytes', () => {
  const facts = intentFacts();
  const record = buildSettlementIntentV1(facts);
  assert.equal(SETTLEMENT_INTENT_FILE, 'settlement-intent.json');
  assert.equal(SETTLEMENT_INTENT_VERSION, 1);
  assert.deepEqual(INTENT_PROOF_KIND, { owner_gone: 'owner_gone', owner_stop_observed: 'owner_stop_observed' });
  assert.ok(Object.isFrozen(INTENT_PROOF_KIND));
  assert.equal(validateSettlementIntentV1(facts), true);
  assert.deepEqual(record, facts);
  assert.deepEqual(Object.keys(record), ['version', 'runId', 'ownerGeneration', 'proof', 'verdict', 'statusPatch', 'close']);
  assert.deepEqual(Object.keys(record.proof), ['kind', 'ownerRole', 'ownerPid', 'ownerGeneration', 'identity']);
  assert.deepEqual(Object.keys(record.close), ['finishedAt', 'endCause', 'endCauseReason', 'recoveryDecision', 'reply']);
  assert.deepEqual(Object.keys(record.close.recoveryDecision), ['disposition', 'childRunId', 'reason']);

  const bytes = settlementIntentBytes(record);
  const parsed = parseSettlementIntentBytes(bytes);
  assert.deepEqual(parsed, record);
  assert.deepEqual(settlementIntentBytes(parsed), bytes);
  for (const value of [record, parsed]) {
    for (const part of [value, value.proof, value.close, value.close.recoveryDecision,
      value.verdict, value.verdict.details, value.verdict.details[0], value.statusPatch, value.statusPatch.details]) {
      assert.ok(Object.isFrozen(part));
    }
  }

  facts.proof.identity = 'foreign';
  facts.verdict.details[0].reason = 'changed';
  facts.statusPatch.details.reason = 'changed';
  facts.close.recoveryDecision.reason = 'changed';
  assert.deepEqual(record, intentFacts());
  assert.throws(() => parseSettlementIntentBytes(Buffer.from([0xff])), /UTF-8/);
});

test('refuses every missing required key and extra keys in closed objects', () => {
  for (const [route, open] of [
    [[], false], [['proof'], false], [['close'], false], [['close', 'recoveryDecision'], false],
    [['verdict'], true], [['statusPatch'], true],
  ]) {
    const nested = (facts) => route.reduce((object, key) => object[key], facts);
    const sample = nested(intentFacts());
    const keys = open ? Object.keys(sample).filter((key) => key !== 'details') : Object.keys(sample);
    for (const key of keys) {
      const facts = intentFacts();
      delete nested(facts)[key];
      assert.throws(() => buildSettlementIntentV1(facts), new RegExp(`${key} is required`));
    }
    if (!open) {
      const facts = intentFacts();
      nested(facts).extra = null;
      assert.throws(() => buildSettlementIntentV1(facts), /extra is not allowed/);
    }
  }
});

test('accepts a mismatched process identity and the close record evidence gaps', () => {
  const facts = intentFacts();
  facts.proof.identity = 'foreign';
  facts.proof.ownerPid = 0x7fffffff;
  Object.assign(facts.close, { endCause: null, endCauseReason: 'not_proven', reply: null });
  assert.deepEqual(parseSettlementIntentBytes(settlementIntentBytes(facts)), facts);
});

for (const [fieldPath, invalid, message] of [
  ['version', 2, /version/],
  ['runId', `legacy-v1-${'a'.repeat(64)}`, /runId/],
  ['ownerGeneration', 0, /ownerGeneration/],
  ['ownerGeneration', 2.5, /ownerGeneration/],
  ['proof.kind', 'manual_stop', /proof\.kind/],
  ['proof.ownerRole', 'stop', /proof\.ownerRole/],
  ['proof.ownerPid', 0, /proof\.ownerPid/],
  ['proof.ownerPid', 1.5, /proof\.ownerPid/],
  ['proof.ownerPid', 0x80000000, /proof\.ownerPid/],
  ['proof.identity', 'alive', /proof\.identity/],
  ['proof.identity', 'unverified', /proof\.identity/],
  ['proof.ownerGeneration', 0, /proof\.ownerGeneration/],
  ['proof.ownerGeneration', 1.5, /proof\.ownerGeneration/],
  ['proof.ownerGeneration', 2, /proof\.ownerGeneration/],
  ['proof.ownerGeneration', 3, /proof\.ownerGeneration/],
  ['verdict', [], /verdict must be a plain object/],
  ['verdict', Object.create({ status: 'FAIL', finished_at: finishedAt }), /verdict must be a plain object/],
  ['verdict.status', 'OK', /verdict\.status/],
  ['verdict.finished_at', '2026-02-30T18:20:00.000Z', /verdict\.finished_at/],
  ['statusPatch', null, /statusPatch must be a plain object/],
  ['statusPatch.state', '', /statusPatch\.state/],
  ['statusPatch.status', 'OK', /statusPatch\.status/],
  ['statusPatch.finished_at', later, /statusPatch\.finished_at/],
  ['close.finishedAt', later, /close\.finishedAt/],
  ['close.endCause', 'invalid', /endCause/],
  ['close.endCauseReason', 'not_proven', /endCauseReason/],
  ['close.recoveryDecision.disposition', 'reserved', /recoveryDecision\.childRunId/],
  ['close.reply', 42, /close\.reply/],
]) {
  test(`refuses ${fieldPath} set to ${String(invalid)}`, () => {
    const facts = intentFacts();
    const route = fieldPath.split('.');
    const field = route.pop();
    route.reduce((object, key) => object[key], facts)[field] = invalid;
    assert.throws(() => validateSettlementIntentV1(facts), message);
  });
}

test('reader reports an absent intent or a non-directory parent', () => withTempTree('settlement-intent-', (runDir) => {
  assert.deepEqual(readSettlementIntent(runDir), { kind: 'absent' });
  const file = path.join(runDir, 'file');
  fs.writeFileSync(file, '', 'utf8');
  assert.deepEqual(readSettlementIntent(file), { kind: 'absent' });
}));

test('reader reports a directory at the intent file path as unreadable', () =>
  withTempTree('settlement-intent-', (runDir) => {
    fs.mkdirSync(path.join(runDir, SETTLEMENT_INTENT_FILE));
    assert.deepEqual(readSettlementIntent(runDir), { kind: 'unreadable' });
  }));

test('reader reports bad JSON and bad intent records as invalid', () => withTempTree('settlement-intent-', (runDir) => {
  const file = path.join(runDir, SETTLEMENT_INTENT_FILE);
  for (const contents of ['broken JSON', '{}']) {
    fs.writeFileSync(file, contents, 'utf8');
    assert.deepEqual(readSettlementIntent(runDir), { kind: 'invalid' });
  }
}));

test('reader returns the frozen record and exact original bytes', () => withTempTree('settlement-intent-', (runDir) => {
  const bytes = Buffer.from(` ${JSON.stringify(intentFacts())}\r\n`, 'utf8');
  fs.writeFileSync(path.join(runDir, SETTLEMENT_INTENT_FILE), bytes);
  const fact = readSettlementIntent(runDir);
  assert.deepEqual(fact, { kind: 'present', value: intentFacts(), bytes });
  assert.ok(Object.isFrozen(fact));
  assert.ok(Object.isFrozen(fact.value));
}));
