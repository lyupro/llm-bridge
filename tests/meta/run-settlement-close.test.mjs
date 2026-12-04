/** Guards OW-098 D20 close-record validation, bytes, and read outcomes. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildSettlementCloseV1, parseSettlementCloseBytes, readSettlementClose, SETTLEMENT_CLOSE_FILE,
  SETTLEMENT_CLOSE_VERSION, settlementCloseBytes, validateSettlementCloseV1,
} from '../../src/home/lib/meta/run-settlement-close.mjs';
import { withTempTree } from '../temp-tree.mjs';

const EXPECTED_BYTES = Buffer.from(`{
  "version": 1,
  "runId": "12345678-9abc-4def-8abc-123456789abc",
  "finishedAt": "2026-12-04T13:50:00.000Z",
  "endCause": "completed",
  "endCauseReason": null,
  "recoveryDecision": {
    "disposition": "reserved",
    "childRunId": "23456789-abcd-4efa-9bcd-23456789abcd",
    "reason": null
  },
  "reply": "Reply: reçu\\r\\n  preserved whitespace \\n"
}
`, 'utf8');

function closeFacts() {
  return {
    reply: 'Reply: reçu\r\n  preserved whitespace \n',
    recoveryDecision: { reason: null, childRunId: '23456789-abcd-4efa-9bcd-23456789abcd', disposition: 'reserved' },
    endCauseReason: null,
    endCause: 'completed',
    finishedAt: '2026-12-04T13:50:00.000Z',
    runId: '12345678-9abc-4def-8abc-123456789abc',
    version: 1,
  };
}

test('builds and parses frozen close records in v1 key order with stable bytes', () => {
  const facts = closeFacts();
  const record = buildSettlementCloseV1(facts);
  const parsed = parseSettlementCloseBytes(Buffer.from(JSON.stringify(facts), 'utf8'));

  assert.equal(SETTLEMENT_CLOSE_FILE, 'settlement-close.json');
  assert.equal(SETTLEMENT_CLOSE_VERSION, 1);
  assert.equal(validateSettlementCloseV1(record), true);
  assert.deepEqual(record, facts);
  assert.deepEqual(parseSettlementCloseBytes(EXPECTED_BYTES), record);

  for (const value of [record, parsed]) {
    assert.deepEqual(Object.keys(value), [
      'version', 'runId', 'finishedAt', 'endCause', 'endCauseReason', 'recoveryDecision', 'reply',
    ]);
    assert.ok(Object.isFrozen(value));
    assert.ok(Object.isFrozen(value.recoveryDecision));
  }

  facts.recoveryDecision.childRunId = null;
  facts.reply = 'changed';
  assert.deepEqual(settlementCloseBytes(record), EXPECTED_BYTES);
  assert.deepEqual(settlementCloseBytes(parsed), EXPECTED_BYTES);
});

test('accepts explicit evidence gaps, no reply file, and an empty reply', () => {
  const facts = { ...closeFacts(), finishedAt: null, endCause: null, endCauseReason: 'not_proven' };
  for (const reply of [null, '']) {
    const record = buildSettlementCloseV1({ ...facts, reply });
    assert.deepEqual(parseSettlementCloseBytes(settlementCloseBytes(record)), { ...facts, reply });
  }
});

for (const [label, fields, error] of [
  ['wrong version', { version: 2 }, /version/],
  ['legacy run ID', { runId: `legacy-v1-${'a'.repeat(64)}` }, /runId/],
  ['bad timestamp', { finishedAt: '2026-02-30T13:50:00.000Z' }, /finishedAt/],
  ['unknown end cause', { endCause: 'unknown' }, /endCause/],
  ['both end cause and reason set', { endCauseReason: 'not_proven' }, /endCauseReason/],
  ['both end cause and reason null', { endCause: null }, /endCauseReason/],
  ['wrong reason for absent end cause', { endCause: null, endCauseReason: 'absent' }, /endCauseReason/],
  ['reservation without a child UUID', {
    recoveryDecision: { disposition: 'reserved', childRunId: null, reason: null },
  }, /recoveryDecision\.childRunId/],
  ['refusal without a reason', {
    recoveryDecision: { disposition: 'refused', childRunId: null, reason: null },
  }, /recoveryDecision\.reason/],
  ['non-text reply', { reply: 42 }, /reply/],
  ['extra key', { extra: null }, /extra/],
]) {
  test(`rejects ${label}`, () => {
    const facts = { ...closeFacts(), ...fields };
    assert.throws(() => validateSettlementCloseV1(facts), error);
    assert.throws(() => buildSettlementCloseV1(facts), error);
    assert.throws(() => parseSettlementCloseBytes(Buffer.from(JSON.stringify(facts), 'utf8')), error);
  });
}

test('rejects every missing v1 key', () => {
  for (const key of Object.keys(closeFacts())) {
    const facts = closeFacts();
    delete facts[key];
    assert.throws(() => buildSettlementCloseV1(facts), new RegExp(`${key} is required`));
  }
});

test('rejects malformed UTF-8 even when decoding with replacement would yield valid JSON', () => {
  const bytes = Buffer.from(EXPECTED_BYTES);
  bytes[bytes.indexOf('Reply')] = 0xff;
  assert.throws(() => parseSettlementCloseBytes(bytes), /UTF-8/);
});

test('the reader reports a missing close file or a non-directory parent as absent', () =>
  withTempTree('settlement-close-', (runDir) => {
    const missing = readSettlementClose(runDir);
    assert.deepEqual(missing, { kind: 'absent' });
    assert.ok(Object.isFrozen(missing));
    assert.deepEqual(fs.readdirSync(runDir), []);

    const file = path.join(runDir, 'file');
    fs.writeFileSync(file, '', 'utf8');
    assert.deepEqual(readSettlementClose(file), { kind: 'absent' });
  }));

test('the reader reports a directory at the close file path as unreadable', () =>
  withTempTree('settlement-close-', (runDir) => {
    fs.mkdirSync(path.join(runDir, SETTLEMENT_CLOSE_FILE));
    const fact = readSettlementClose(runDir);
    assert.deepEqual(fact, { kind: 'unreadable' });
    assert.ok(Object.isFrozen(fact));
  }));

for (const contents of ['broken JSON', '{}']) {
  test(`the reader reports ${contents} as invalid`, () => withTempTree('settlement-close-', (runDir) => {
    const file = path.join(runDir, SETTLEMENT_CLOSE_FILE);
    fs.writeFileSync(file, contents, 'utf8');
    const fact = readSettlementClose(runDir);
    assert.deepEqual(fact, { kind: 'invalid' });
    assert.ok(Object.isFrozen(fact));
    assert.equal(fs.readFileSync(file, 'utf8'), contents);
  }));
}

test('the reader returns the exact bytes with the parsed record', () => withTempTree('settlement-close-', (runDir) => {
  const bytes = Buffer.from(` ${JSON.stringify(closeFacts())}\r\n`, 'utf8');
  const file = path.join(runDir, SETTLEMENT_CLOSE_FILE);
  fs.writeFileSync(file, bytes);

  const fact = readSettlementClose(runDir);
  assert.deepEqual(fact, { kind: 'present', value: buildSettlementCloseV1(closeFacts()), bytes });
  assert.ok(Object.isFrozen(fact));
  assert.ok(Object.isFrozen(fact.value));
  assert.ok(Object.isFrozen(fact.value.recoveryDecision));
  assert.deepEqual(fs.readFileSync(file), bytes);
}));
