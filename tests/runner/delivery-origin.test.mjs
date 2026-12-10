/** Guards OW-098 D31 provenance and the one-time publication boundary. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildRunRegistrationV1, RUN_REGISTRATION_FILE, runRegistrationBytes,
} from '../../src/home/lib/meta/run-registration-record.mjs';
import { writeStatus } from '../../src/home/lib/meta/run-state.mjs';
import { publishRunBytesOnce } from '../../src/home/lib/publish-once.mjs';
import {
  deliveryOriginRecord, publishDeliveryOrigin, readDeliveryOrigin, resolveDeliveryOrigin,
} from '../../src/home/lib/runner/delivery-origin.mjs';
import { readEvidenceConflict } from '../../src/home/lib/runner/evidence-conflict.mjs';
import { publishRepositoryIdentity } from '../../src/home/lib/runner/repository-identity.mjs';
import { newRunId, publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { publishSendEvidence } from '../../src/home/lib/runner/send-evidence.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const ORIGIN_FILE = 'delivery-origin.json';
const CONFLICT_FILE = 'delivery-origin.json.conflict.json';
const SEND_FILE = 'send-evidence.json';
const THREAD_ID = '12345678-9abc-4def-8abc-123456789abc';
const OTHER_THREAD = '23456789-abcd-4efa-9bcd-23456789abcd';
const ORDER_ID = 'OW-098';
const IDENTITY = { version: 1, gitCommonDir: '/repository/.git', rootCommits: ['a'.repeat(40)], reason: null };
const OTHER_IDENTITY = { ...IDENTITY, rootCommits: ['b'.repeat(40)] };
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const COMPLETED = { status: 'completed', bytes: 11, stdinSha256: sha256('preamble\nOW') };
const BODY_SHA = sha256('OW');

function expectation(runId = newRunId()) {
  return { runId, orderId: ORDER_ID, repositoryIdentity: IDENTITY, threadId: THREAD_ID };
}

function makeRun(root, name = 'predecessor', { legacy = false } = {}) {
  const marker = legacy ? '_' : '.rid1_';
  const runDir = path.join(root, 'project', `2026-12-10_014700${marker}${name}`);
  fs.mkdirSync(runDir, { recursive: true });
  const runId = legacy ? null : newRunId();
  if (runId !== null) publishRunId(runDir, runId);
  writeStatus(runDir, { order_id: ORDER_ID, repository_identity_expected: true });
  publishRepositoryIdentity(runDir, IDENTITY);
  fs.writeFileSync(path.join(runDir, 'events.jsonl'),
    `${JSON.stringify({ type: 'thread.started', thread_id: THREAD_ID })}\n`, 'utf8');
  return { runDir, runId };
}

function sendBody(runDir, send = COMPLETED, taskBodySha256 = BODY_SHA) {
  assert.equal(publishSendEvidence({ runDir, send, taskBodySha256 }).outcome, 'published');
  return fs.readFileSync(path.join(runDir, SEND_FILE));
}

function recordRegistration({ runDir, runId }, overrides = {}) {
  const registration = buildRunRegistrationV1({
    version: 1, runId, settlementGeneration: 1, orderId: ORDER_ID, phase: '7.5d1', agent: 'coder',
    registeredAt: '2026-12-10T01:47:00.000Z', requestedModel: null, requestedModelSource: 'codex default',
    repositoryIdentity: IDENTITY, ...overrides,
  });
  writeStatus(runDir, { settlement_generation: 1 });
  assert.equal(publishRunBytesOnce(path.join(runDir, RUN_REGISTRATION_FILE),
    runRegistrationBytes(registration)).outcome, 'published');
}

function checkNotProven(predecessorDir, predecessorRunId, expected = expectation()) {
  const resolution = resolveDeliveryOrigin({ predecessorDir, expected });
  assert.equal(resolution.kind, 'not_proven');
  assert.equal(resolution.predecessorRunId, predecessorRunId);
  assert.ok(typeof resolution.detail === 'string' && resolution.detail.length > 0);
  assert.deepEqual(deliveryOriginRecord({ expected, predecessorRunId, resolution }), {
    version: 1, runId: expected.runId, predecessorRunId, originRunId: null, resumeLinkReason: 'not_proven',
    orderId: expected.orderId, repositoryIdentity: expected.repositoryIdentity, threadId: expected.threadId,
    originSendEvidenceSha256: null,
  });
}

for (const marked of [false, true]) {
  test(`fresh ${marked ? 'registered' : 'unmarked'} predecessor proves delivery with the exact send-evidence digest`, () => {
    const predecessor = makeRun(makeTempTree('delivery-origin-fresh-'));
    if (marked) recordRegistration(predecessor);
    const bytes = sendBody(predecessor.runDir);
    const expected = expectation();
    const resolution = resolveDeliveryOrigin({ predecessorDir: predecessor.runDir, expected });
    assert.deepEqual(resolution, {
      kind: 'proven', predecessorRunId: predecessor.runId, originRunId: predecessor.runId,
      originSendEvidenceSha256: sha256(bytes),
    });
    assert.deepEqual(deliveryOriginRecord({ expected, predecessorRunId: predecessor.runId, resolution }), {
      version: 1, runId: expected.runId, predecessorRunId: predecessor.runId, originRunId: predecessor.runId,
      resumeLinkReason: null, orderId: ORDER_ID, repositoryIdentity: IDENTITY, threadId: THREAD_ID,
      originSendEvidenceSha256: sha256(bytes),
    });
  });
}

test('D31 continuation C inherits A from B after A is deleted', async () => {
  const root = makeTempTree('delivery-origin-chain-');
  const a = makeRun(root, 'a');
  const b = makeRun(root, 'b');
  const bytes = sendBody(a.runDir);
  const expectedForB = expectation(b.runId);
  const resolutionForB = resolveDeliveryOrigin({ predecessorDir: a.runDir, expected: expectedForB });
  const recordForB = deliveryOriginRecord({ expected: expectedForB, predecessorRunId: a.runId, resolution: resolutionForB });
  assert.equal(publishDeliveryOrigin({ runDir: b.runDir, record: recordForB }).outcome, 'published');
  await removeTempTree(a.runDir);
  assert.equal(fs.existsSync(a.runDir), false);

  const expectedForC = expectation();
  const resolutionForC = resolveDeliveryOrigin({ predecessorDir: b.runDir, expected: expectedForC });
  const recordForC = deliveryOriginRecord({ expected: expectedForC, predecessorRunId: b.runId, resolution: resolutionForC });
  assert.equal(recordForC.predecessorRunId, b.runId);
  assert.equal(recordForC.originRunId, a.runId);
  assert.equal(recordForC.originSendEvidenceSha256, sha256(bytes));
  assert.equal(recordForC.resumeLinkReason, null);
});

test('the evidence digest covers whitespace preserved in the saved file', () => {
  const { runDir, runId } = makeRun(makeTempTree('delivery-origin-bytes-'));
  const original = sendBody(runDir);
  const file = path.join(runDir, SEND_FILE);
  fs.appendFileSync(file, '\n', 'utf8');
  const resolution = resolveDeliveryOrigin({ predecessorDir: runDir, expected: expectation() });
  assert.equal(resolution.originRunId, runId);
  assert.equal(resolution.originSendEvidenceSha256, sha256(fs.readFileSync(file)));
  assert.notEqual(resolution.originSendEvidenceSha256, sha256(original));
});

for (const [label, prepare] of [
  ['missing send evidence', () => {}],
  ['unparseable send evidence', ({ runDir }) => fs.writeFileSync(path.join(runDir, SEND_FILE), '{', 'utf8')],
  ['failed send', ({ runDir }) => sendBody(runDir, { status: 'failed', error: 'closed' })],
  ['unknown send', ({ runDir }) => sendBody(runDir, { status: 'unknown' })],
  ['piped order with null body claim', ({ runDir }) => sendBody(runDir, COMPLETED, null)],
  ['completed send with null stdin hash', ({ runDir }) => sendBody(runDir, { ...COMPLETED, stdinSha256: null })],
  ['completed send with invalid task hash', ({ runDir }) => sendBody(runDir, COMPLETED, 'not-a-hash')],
  ['body hash without the inclusion claim', ({ runDir }) => {
    const bytes = sendBody(runDir);
    const record = { ...JSON.parse(bytes), bodyIncludedAndWriteCompleted: null };
    fs.unlinkSync(path.join(runDir, SEND_FILE));
    publishRunBytesOnce(path.join(runDir, SEND_FILE), Buffer.from(`${JSON.stringify(record)}\n`, 'utf8'));
  }],
  ['foreign send UUID with valid-looking hashes', ({ runDir }, root) => {
    const other = makeRun(root, 'other');
    const bytes = sendBody(other.runDir);
    publishRunBytesOnce(path.join(runDir, SEND_FILE), bytes);
  }],
]) {
  test(`${label} gives not_proven`, () => {
    const root = makeTempTree('delivery-origin-send-');
    const predecessor = makeRun(root);
    prepare(predecessor, root);
    checkNotProven(predecessor.runDir, predecessor.runId);
  });
}

for (const [label, change] of [
  ['order mismatch', { orderId: 'OW-099' }],
  ['repository mismatch', { repositoryIdentity: OTHER_IDENTITY }],
  ['thread mismatch', { threadId: OTHER_THREAD }],
]) {
  test(`fresh predecessor with ${label} gives not_proven`, () => {
    const { runDir, runId } = makeRun(makeTempTree('delivery-origin-binding-'));
    sendBody(runDir);
    checkNotProven(runDir, runId, { ...expectation(), ...change });
  });
}

test('fresh predecessor without a recorded Codex thread gives not_proven', () => {
  const { runDir, runId } = makeRun(makeTempTree('delivery-origin-thread-'));
  sendBody(runDir);
  fs.writeFileSync(path.join(runDir, 'events.jsonl'), '', 'utf8');
  checkNotProven(runDir, runId);
});

test('fresh predecessor without a recorded order gives not_proven', () => {
  const { runDir, runId } = makeRun(makeTempTree('delivery-origin-order-'));
  sendBody(runDir);
  writeStatus(runDir, { order_id: null });
  checkNotProven(runDir, runId);
});

for (const [label, prepare] of [
  ['missing registration for the settlement marker', ({ runDir }) => writeStatus(runDir, { settlement_generation: 1 })],
  ['foreign UUID in registration', (predecessor) => recordRegistration(predecessor, { runId: newRunId() })],
  ['conflicting settlement generations', (predecessor) => recordRegistration(predecessor, { settlementGeneration: 2 })],
  ['foreign order in registration', (predecessor) => recordRegistration(predecessor, { orderId: 'OW-099' })],
  ['foreign repository in registration', (predecessor) => recordRegistration(predecessor, { repositoryIdentity: OTHER_IDENTITY })],
]) {
  test(`${label} gives not_proven despite matching unmarked facts`, () => {
    const predecessor = makeRun(makeTempTree('delivery-origin-registration-'));
    sendBody(predecessor.runDir);
    prepare(predecessor);
    checkNotProven(predecessor.runDir, predecessor.runId);
  });
}

test('matching failed repository captures give not_proven', () => {
  const { runDir, runId } = makeRun(makeTempTree('delivery-origin-repository-'));
  sendBody(runDir);
  const unavailable = { ...IDENTITY, rootCommits: null, reason: 'probe_failed' };
  publishRepositoryIdentity(runDir, unavailable);
  checkNotProven(runDir, runId, { ...expectation(), repositoryIdentity: unavailable });
});

test('legacy predecessor ID gives not_proven with no recorded predecessor ID', () => {
  const root = makeTempTree('delivery-origin-legacy-');
  const { runDir } = makeRun(root, 'legacy', { legacy: true });
  checkNotProven(runDir, null);
});

test('unusable modern predecessor ID gives not_proven with no recorded predecessor ID', () => {
  const { runDir } = makeRun(makeTempTree('delivery-origin-run-id-'));
  sendBody(runDir);
  fs.writeFileSync(path.join(runDir, 'run-id.json'), '{', 'utf8');
  checkNotProven(runDir, null);
});

test('missing predecessor directory gives not_proven with no recorded predecessor ID', () => {
  const root = makeTempTree('delivery-origin-missing-');
  checkNotProven(path.join(root, 'missing'), null);
});

function makeProvenRecord(runId = newRunId()) {
  const predecessorRunId = newRunId();
  return deliveryOriginRecord({
    expected: expectation(runId), predecessorRunId,
    resolution: { kind: 'proven', originRunId: predecessorRunId, originSendEvidenceSha256: sha256('evidence') },
  });
}

for (const [label, change] of [
  ['foreign runId', { runId: newRunId() }],
  ['foreign orderId', { orderId: 'OW-099' }],
  ['foreign repository', { repositoryIdentity: OTHER_IDENTITY }],
  ['foreign threadId', { threadId: OTHER_THREAD }],
  ['explicit not_proven', { originRunId: null, resumeLinkReason: 'not_proven', originSendEvidenceSha256: null }],
  ['inconsistent proof fields', { originRunId: null }],
]) {
  test(`predecessor origin with ${label} gives not_proven even when fresh send evidence would qualify`, () => {
    const { runDir, runId } = makeRun(makeTempTree('delivery-origin-inherit-'));
    sendBody(runDir);
    const record = { ...makeProvenRecord(runId), ...change };
    assert.equal(publishDeliveryOrigin({ runDir, record }).outcome, 'published');
    checkNotProven(runDir, runId);
  });
}

test('publication writes compact ordered JSON, repeats identical bytes, and preserves the first origin and dispute', () => {
  const runDir = makeTempTree('delivery-origin-publish-');
  const runId = newRunId();
  publishRunId(runDir, runId);
  const record = makeProvenRecord();
  assert.equal(publishDeliveryOrigin({ runDir, record }).outcome, 'published');
  const file = path.join(runDir, ORIGIN_FILE);
  const first = fs.readFileSync(file, 'utf8');
  assert.equal(first, `${JSON.stringify(record)}\n`);
  assert.deepEqual(Object.keys(JSON.parse(first)), [
    'version', 'runId', 'predecessorRunId', 'originRunId', 'resumeLinkReason',
    'orderId', 'repositoryIdentity', 'threadId', 'originSendEvidenceSha256',
  ]);
  assert.equal(publishDeliveryOrigin({ runDir, record: { ...record } }).outcome, 'existing');
  const conflictFile = path.join(runDir, CONFLICT_FILE);
  assert.equal(fs.existsSync(conflictFile), false);
  const rejected = { ...record, threadId: OTHER_THREAD };
  assert.equal(publishDeliveryOrigin({ runDir, record: rejected }).outcome, 'conflict');
  assert.equal(fs.readFileSync(file, 'utf8'), first);
  const dispute = fs.readFileSync(conflictFile, 'utf8');
  assert.deepEqual(JSON.parse(dispute), {
    version: 1, runId, file: ORIGIN_FILE,
    existingSha256: sha256(first), rejectedSha256: sha256(`${JSON.stringify(rejected)}\n`),
  });
  assert.equal(publishDeliveryOrigin({ runDir, record: { ...record, orderId: 'OW-099' } }).outcome, 'conflict');
  assert.equal(fs.readFileSync(file, 'utf8'), first);
  assert.equal(fs.readFileSync(conflictFile, 'utf8'), dispute);
  assert.deepEqual(readDeliveryOrigin(runDir), record);
  assert.throws(() => publishDeliveryOrigin({ runDir: path.join(runDir, 'missing'), record }), { code: 'ENOENT' });
});

test('an origin dispute without a readable recorded run ID carries a null ID', () => {
  const runDir = makeTempTree('delivery-origin-publish-');
  const record = makeProvenRecord();
  assert.equal(publishDeliveryOrigin({ runDir, record }).outcome, 'published');
  assert.equal(publishDeliveryOrigin({ runDir, record: { ...record, threadId: OTHER_THREAD } }).outcome, 'conflict');
  const conflict = readEvidenceConflict({ runDir, file: ORIGIN_FILE });
  assert.equal(conflict.kind, 'recorded');
  assert.equal(conflict.record.runId, null);
});

test('reader accepts an exact not_proven record with no predecessor UUID', () => {
  const runDir = makeTempTree('delivery-origin-unproven-');
  const expected = expectation();
  const predecessorDir = path.join(runDir, 'missing');
  const resolution = resolveDeliveryOrigin({ predecessorDir, expected });
  const record = deliveryOriginRecord({ expected, predecessorRunId: null, resolution });
  assert.equal(publishDeliveryOrigin({ runDir, record }).outcome, 'published');
  assert.deepEqual(readDeliveryOrigin(runDir), record);
});

for (const [label, alter] of [
  ['reordered key', ({ version, ...record }) => ({ ...record, version })],
  ['extra key', (record) => ({ ...record, extra: true })],
  ['missing key', ({ predecessorRunId, ...record }) => record],
  ['unsupported version', (record) => ({ ...record, version: 2 })],
  ['invalid digest', (record) => ({ ...record, originSendEvidenceSha256: 'not-a-hash' })],
  ['proof with no predecessor UUID', (record) => ({ ...record, predecessorRunId: null })],
  ['not_proven with a populated origin', (record) => ({ ...record, resumeLinkReason: 'not_proven' })],
]) {
  test(`strict reader rejects ${label}`, () => {
    const runDir = makeTempTree('delivery-origin-reader-');
    const record = alter(makeProvenRecord());
    fs.writeFileSync(path.join(runDir, ORIGIN_FILE), `${JSON.stringify(record)}\n`, 'utf8');
    assert.deepEqual(readDeliveryOrigin(runDir), { kind: 'invalid', reason: 'shape' });
  });
}
