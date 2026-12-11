/** Guards OW-098 D35 validation and exact bytes for one published attempt. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildRunRegistrationV1, RUN_REGISTRATION_FILE, runRegistrationBytes,
} from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_GENERATION_STATUS_KEY } from '../../src/home/lib/meta/run-registration-reader.mjs';
import {
  buildSettlementV1, SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE, settlementBytes,
} from '../../src/home/lib/meta/run-settlement.mjs';
import { publishRunBytesOnce } from '../../src/home/lib/publish-once.mjs';
import { readPublishedSettlement } from '../../src/home/lib/runner/published-settlement.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { closeRunSettlement, settleRun } from '../../src/home/lib/runner/run-settlement-seal.mjs';
import { withTempTree } from '../temp-tree.mjs';

const RUN_ID = '12345678-9abc-4def-8abc-123456789abc';
const OTHER_RUN_ID = '23456789-abcd-4efa-9bcd-23456789abcd';
const REGISTERED_AT = '2026-12-10T21:40:00.000Z';
const REPOSITORY_IDENTITY = { version: 1, gitCommonDir: '/repo/.git', rootCommits: [], reason: null };
const OBSERVATIONS = {
  finishedAt: '2026-12-10T21:41:00.000Z',
  endCause: 'completed',
  recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
};

function settlementV1(runId) {
  return buildSettlementV1({
    version: 1,
    runId,
    orderId: 'OW-098',
    phase: '7.7a',
    agent: 'codex',
    repositoryIdentity: REPOSITORY_IDENTITY,
    registeredAt: REGISTERED_AT,
    ...OBSERVATIONS,
    lifecycle: 'terminal',
    outcome: 'OK',
    outcomeReason: null,
    endCauseReason: null,
    artifacts: {
      task: { path: null, sha256: null, reason: 'absent' },
      report: { path: null, sha256: null, reason: 'absent' },
    },
    delivery: {
      stdinSha256: null, taskBodySha256: null, bodyIncludedAndWriteCompleted: null,
      resumedFromRunId: null, reason: 'not_captured',
    },
    model: {
      served: null, servedSource: null, servedReason: 'not_reported', requested: null, requestedSource: null,
    },
  });
}

function withAttempt(work) {
  return withTempTree('published-settlement-', (root) => {
    const dir = path.join(root, '2026-12-10_214000.rid1_run');
    fs.mkdirSync(dir);
    return work(dir);
  });
}

function publishV1Settlement(dir) {
  // D35 exposes the original Buffer, including the stored leading space and final CRLF.
  const bytes = Buffer.from(` ${JSON.stringify(settlementV1(RUN_ID))}\r\n`, 'utf8');
  publishRunBytesOnce(path.join(dir, SETTLEMENT_SEAL_FILE), bytes);
  assert.deepEqual(settleRun(dir), { outcome: 'published' });
}

function publishV2Settlement(dir) {
  const registration = buildRunRegistrationV1({
    version: 1,
    runId: RUN_ID,
    settlementGeneration: 1,
    orderId: 'OW-098',
    phase: '7.7a',
    agent: 'codex',
    registeredAt: REGISTERED_AT,
    requestedModel: 'test-model',
    requestedModelSource: 'family',
    repositoryIdentity: REPOSITORY_IDENTITY,
  });
  fs.writeFileSync(path.join(dir, RUN_REGISTRATION_FILE), runRegistrationBytes(registration));
  fs.writeFileSync(path.join(dir, 'status.json'),
    JSON.stringify({ status: 'OK', [SETTLEMENT_GENERATION_STATUS_KEY]: 1 }), 'utf8');
  fs.writeFileSync(path.join(dir, 'meta.json'), '{"status":"OK"}', 'utf8');
  assert.equal(closeRunSettlement(dir, OBSERVATIONS).outcome, 'settled');
}

function readWithoutChangingFolder(dir) {
  const entries = fs.readdirSync(dir).sort();
  const result = readPublishedSettlement(dir);
  assert.deepEqual(fs.readdirSync(dir).sort(), entries);
  assert.ok(Object.isFrozen(result));
  return result;
}

test('returns absent when only the seal exists', () => withAttempt((dir) => {
  publishRunId(dir, RUN_ID);
  publishRunBytesOnce(path.join(dir, SETTLEMENT_SEAL_FILE), settlementBytes(settlementV1(RUN_ID)));

  assert.deepEqual(readWithoutChangingFolder(dir), { kind: 'absent' });
  const names = {
    runName: path.basename(dir),
    get projectName() { assert.fail('An absent settlement must return before looking up the run ID'); },
  };
  assert.deepEqual(readPublishedSettlement(dir, names), { kind: 'absent' });
}));

for (const [version, publish] of [[1, publishV1Settlement], [2, publishV2Settlement]]) {
  test(`reads a published v${version} settlement once and returns its Buffer and record`, (t) => withAttempt((dir) => {
    publishRunId(dir, RUN_ID);
    publish(dir);
    const file = path.join(dir, SETTLEMENT_FILE);
    const storedBytes = fs.readFileSync(file);
    const readFile = t.mock.method(fs, 'readFileSync');

    const result = readWithoutChangingFolder(dir);
    const settlementReads = readFile.mock.calls.filter(({ arguments: [filename] }) => filename === file);
    assert.equal(settlementReads.length, 1);
    assert.equal(result.kind, 'valid');
    assert.equal(result.bytes, settlementReads[0].result);
    assert.deepEqual(result.bytes, storedBytes);
    const { version: recordVersion, runId, orderId, lifecycle } = result.record;
    assert.deepEqual({ version: recordVersion, runId, orderId, lifecycle }, {
      version, runId: RUN_ID, orderId: 'OW-098', lifecycle: 'terminal',
    });
    assert.deepEqual(fs.readFileSync(file), storedBytes);

    const list = t.mock.method(fs, 'readdirSync');
    const names = { projectName: path.basename(path.dirname(dir)), runName: path.basename(dir) };
    assert.deepEqual(readPublishedSettlement(dir, names), result);
    assert.equal(list.mock.callCount(), 0);
  }));
}

for (const [label, recordedId, bytes, reason] of [
  ['corrupt JSON', RUN_ID, Buffer.from('not JSON', 'utf8'), /JSON/],
  ['a different runId', RUN_ID, settlementBytes(settlementV1(OTHER_RUN_ID)), /runId does not match/],
  ['a missing run-id.json', null, settlementBytes(settlementV1(RUN_ID)), /Recorded run ID required/],
  ['an unknown version', RUN_ID, Buffer.from(JSON.stringify({ ...settlementV1(RUN_ID), version: 99 }), 'utf8'),
    /version must be 1 or 2/],
]) {
  test(`returns invalid with the integrity reason for ${label}`, () => withAttempt((dir) => {
    if (recordedId !== null) publishRunId(dir, recordedId);
    const file = path.join(dir, SETTLEMENT_FILE);
    fs.writeFileSync(file, bytes);

    const result = readWithoutChangingFolder(dir);
    assert.equal(result.kind, 'invalid');
    assert.ok(result.reason.startsWith(`Settlement integrity failure for ${file}: `));
    assert.match(result.reason, reason);
    assert.deepEqual(fs.readFileSync(file), bytes);
  }));
}

test('returns invalid for an unreadable settlement', () => withAttempt((dir) => {
  publishRunId(dir, RUN_ID);
  const file = path.join(dir, SETTLEMENT_FILE);
  fs.mkdirSync(file);

  const result = readWithoutChangingFolder(dir);
  assert.equal(result.kind, 'invalid');
  assert.ok(result.reason.startsWith(`Settlement integrity failure for ${file}: `));
}));

test('propagates errors outside settlement integrity', () => {
  assert.throws(() => readPublishedSettlement(null), { code: 'ERR_INVALID_ARG_TYPE' });
});
