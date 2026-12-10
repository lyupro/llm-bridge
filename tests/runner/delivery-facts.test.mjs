/** Verifies the independent, attempt-local delivery claims in OW-098 D29/D31/D33. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { collectDeliveryFacts } from '../../src/home/lib/runner/delivery-facts.mjs';
import { deliveryOriginRecord, publishDeliveryOrigin } from '../../src/home/lib/runner/delivery-origin.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { publishSendEvidence } from '../../src/home/lib/runner/send-evidence.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = '12345678-9abc-4def-8abc-123456789abc';
const predecessorRunId = '23456789-abcd-4efa-9bcd-23456789abcd';
const originRunId = '34567890-abcd-4efa-9bcd-34567890abcd';
const repositoryIdentity = { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null };
const registration = { runId, orderId: 'OW-098', repositoryIdentity };
const threadId = 'frozen-codex-thread';
const stdinSha256 = 'a'.repeat(64);
const taskBodySha256 = 'b'.repeat(64);
const sendFile = 'send-evidence.json';
const originFile = 'delivery-origin.json';
const completed = { status: 'completed', stdinSha256, bytes: 42 };
const noClaims = {
  stdinSha256: null, taskBodySha256: null, bodyIncludedAndWriteCompleted: null,
  resumedFromRunId: null, resumeLinkReason: null, reason: 'not_captured',
};
const write = (dir, file, value) => fs.writeFileSync(path.join(dir, file), `${JSON.stringify(value)}\n`, 'utf8');

function withAttempt(work) {
  return withTempTree('delivery-facts-', (dir) => {
    publishRunId(dir, runId);
    return work(dir);
  });
}

function collect(dir, continuation = false, preStartRefused = false) {
  return collectDeliveryFacts(dir, { registration, continuation, preStartRefused });
}

function send(dir, body = null, outcome = completed) {
  assert.equal(publishSendEvidence({ runDir: dir, send: outcome, taskBodySha256: body }).outcome, 'published');
}

function originRecord(resolution = { kind: 'proven', originRunId, originSendEvidenceSha256: 'c'.repeat(64) }) {
  return deliveryOriginRecord({ expected: { ...registration, threadId }, predecessorRunId, resolution });
}

function setOrigin(dir, record = originRecord()) {
  assert.equal(publishDeliveryOrigin({ runDir: dir, record }).outcome, 'published');
  write(dir, 'worker.json', { resume: { thread_id: threadId } });
}

test('completed sends use only the recorded hashes and body claim', () => withAttempt((dir) => {
  send(dir, taskBodySha256);
  assert.deepEqual(collect(dir).delivery, {
    ...noClaims, stdinSha256, taskBodySha256, bodyIncludedAndWriteCompleted: true, reason: null,
  });
  fs.unlinkSync(path.join(dir, sendFile));
  send(dir);
  assert.deepEqual(collect(dir).delivery, { ...noClaims, stdinSha256, reason: null });
  assert.deepEqual(collect(dir, true).delivery, {
    ...noClaims, stdinSha256, reason: null, resumeLinkReason: 'not_proven',
  });
}));

test('failed and unknown sends preserve only the task-body hash', () => withAttempt((dir) => {
  for (const outcome of [{ status: 'failed', error: 'EPIPE' }, { status: 'unknown' }]) {
    send(dir, taskBodySha256, outcome);
    assert.deepEqual(collect(dir), {
      delivery: { ...noClaims, taskBodySha256 }, rejected: [], threadUnreadable: false,
    });
    fs.unlinkSync(path.join(dir, sendFile));
  }
}));

test('missing send evidence uses not_attempted only with a proven pre-start refusal', () => withAttempt((dir) => {
  assert.deepEqual(collect(dir), { delivery: noClaims, rejected: [], threadUnreadable: false });
  assert.deepEqual(collect(dir, false, true).delivery, { ...noClaims, reason: 'not_attempted' });
  send(dir, null, { status: 'unknown' });
  assert.deepEqual(collect(dir, false, true).delivery, noClaims);
}));

test('strict send validation rejects malformed JSON, bytes, keys and outcome fields', () => withAttempt((dir) => {
  send(dir, taskBodySha256);
  const file = path.join(dir, sendFile);
  const initial = JSON.parse(fs.readFileSync(file, 'utf8'));
  const { stdinBytes, ...missingKey } = initial;
  for (const record of [
    { ...initial, extra: true }, missingKey, { ...initial, version: 2 },
    { ...initial, runId: 'bad' }, { ...initial, stdinBytes: -1 }, { ...initial, stdinBytes: 1.5 },
    { ...initial, stdinSha256: null }, { ...initial, taskBodySha256: 'not-a-hash' },
    { ...initial, bodyIncludedAndWriteCompleted: null }, { ...initial, error: 'unexpected error' },
    { ...initial, outcome: 'failed' }, { ...initial, outcome: 'unknown' }, { ...initial, outcome: 'invented' },
    { ...initial, outcome: 'failed', stdinSha256: null, stdinBytes: null, bodyIncludedAndWriteCompleted: null },
    { ...initial, outcome: 'unknown', stdinSha256: null, stdinBytes: null,
      bodyIncludedAndWriteCompleted: null, error: 'unexpected error' },
  ]) {
    write(dir, sendFile, record);
    assert.deepEqual(collect(dir).rejected, [{ file: sendFile, reason: 'shape' }], JSON.stringify(record));
    assert.deepEqual(collect(dir).delivery, { ...noClaims, reason: 'integrity_rejected' });
  }
  for (const bytes of [Buffer.from('{', 'utf8'), Buffer.from([0xff])]) {
    fs.writeFileSync(file, bytes);
    assert.deepEqual(collect(dir).rejected, [{ file: sendFile, reason: 'json' }]);
  }
}));

test('a foreign send clears only send claims and the proven local origin survives', () => withAttempt((dir) => {
  send(dir);
  const record = JSON.parse(fs.readFileSync(path.join(dir, sendFile), 'utf8'));
  write(dir, sendFile, { ...record, runId: predecessorRunId });
  setOrigin(dir);
  assert.deepEqual(collect(dir, true), {
    delivery: { ...noClaims, resumedFromRunId: originRunId, reason: 'integrity_rejected' },
    rejected: [{ file: sendFile, reason: 'run-id-mismatch' }], threadUnreadable: false,
  });
}));

test('a continuation carrying a task-body hash is contradictory even if its send failed', () => withAttempt((dir) => {
  for (const outcome of [completed, { status: 'failed', error: 'EPIPE' }]) {
    send(dir, taskBodySha256, outcome);
    assert.deepEqual(collect(dir, true), {
      delivery: { ...noClaims, reason: 'integrity_rejected', resumeLinkReason: 'not_proven' },
      rejected: [{ file: sendFile, reason: 'task-body-on-continuation' }], threadUnreadable: false,
    });
    fs.unlinkSync(path.join(dir, sendFile));
  }
}));

test('a wrong-thread origin clears only the resume link and the verified stdin survives', () => withAttempt((dir) => {
  send(dir);
  setOrigin(dir, { ...originRecord(), threadId: 'foreign-thread' });
  assert.deepEqual(collect(dir, true), {
    delivery: { ...noClaims, stdinSha256, reason: null, resumeLinkReason: 'integrity_rejected' },
    rejected: [{ file: originFile, reason: 'thread-id-mismatch' }], threadUnreadable: false,
  });
}));

test('a missing origin and an explicit not_proven origin both give ordinary gaps', () => withAttempt((dir) => {
  const expected = { delivery: { ...noClaims, resumeLinkReason: 'not_proven' }, rejected: [], threadUnreadable: false };
  assert.deepEqual(collect(dir, true), expected);
  setOrigin(dir, originRecord({ kind: 'not_proven' }));
  assert.deepEqual(collect(dir, true), expected);
}));

test('continuation origins must have the exact shape and match the attempt registration', () => withAttempt((dir) => {
  setOrigin(dir);
  for (const [change, reason] of [
    [{ extra: true }, 'shape'],
    [{ runId: predecessorRunId }, 'run-id-mismatch'],
    [{ orderId: 'OW-099' }, 'order-id-mismatch'],
    [{ repositoryIdentity: { ...repositoryIdentity, gitCommonDir: '/other/.git' } }, 'repository-identity-mismatch'],
  ]) {
    write(dir, originFile, { ...originRecord(), ...change });
    assert.deepEqual(collect(dir, true), {
      delivery: { ...noClaims, resumeLinkReason: 'integrity_rejected' },
      rejected: [{ file: originFile, reason }], threadUnreadable: false,
    });
  }
}));

test('fresh attempts reject an origin entry or a conflict record even without its witness', () => withAttempt((dir) => {
  setOrigin(dir);
  assert.deepEqual(collect(dir), {
    delivery: { ...noClaims, resumeLinkReason: 'integrity_rejected' },
    rejected: [{ file: originFile, reason: 'origin-on-fresh-attempt' }], threadUnreadable: false,
  });
  fs.unlinkSync(path.join(dir, originFile));
  write(dir, `${originFile}.conflict.json`, {});
  assert.deepEqual(collect(dir), {
    delivery: { ...noClaims, resumeLinkReason: 'integrity_rejected' },
    rejected: [{ file: originFile, reason: 'invalid-conflict-record' }], threadUnreadable: false,
  });
}));

test('recorded and malformed disputes reject parsing winners in send-then-origin order', () => withAttempt((dir) => {
  send(dir);
  setOrigin(dir);
  fs.writeFileSync(path.join(dir, `${sendFile}.conflict.json`), '{', 'utf8');
  assert.equal(publishDeliveryOrigin({ runDir: dir, record: { ...originRecord(), threadId: 'other' } }).outcome, 'conflict');
  assert.deepEqual(collect(dir, true), {
    delivery: { ...noClaims, reason: 'integrity_rejected', resumeLinkReason: 'integrity_rejected' },
    rejected: [
      { file: sendFile, reason: 'invalid-conflict-record' },
      { file: originFile, reason: 'publication-conflict' },
    ],
    threadUnreadable: false,
  });
}));

test('an unreadable frozen thread is noted while the local origin still proves the link', (t) => withAttempt((dir) => {
  setOrigin(dir);
  fs.writeFileSync(path.join(dir, 'worker.json'), '{', 'utf8');
  const spy = t.mock.method(fs, 'readFileSync');
  try {
    assert.deepEqual(collect(dir, true), {
      delivery: { ...noClaims, resumedFromRunId: originRunId }, rejected: [], threadUnreadable: true,
    });
    assert.ok(spy.mock.calls.every(({ arguments: [file] }) => path.dirname(file) === dir));
  } finally {
    spy.mock.restore();
  }
}));
