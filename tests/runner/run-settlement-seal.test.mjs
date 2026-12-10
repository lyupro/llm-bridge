/** Guards OW-098 D19 and D20 attempt binding and byte-for-byte publication retries. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildRunRegistrationV1, RUN_REGISTRATION_FILE, runRegistrationBytes,
} from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_GENERATION_STATUS_KEY } from '../../src/home/lib/meta/run-registration-reader.mjs';
import { parseSettlementCloseBytes, SETTLEMENT_CLOSE_FILE } from '../../src/home/lib/meta/run-settlement-close.mjs';
import {
  buildSettlementV1, parseSettlementBytes, SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE, settlementBytes,
} from '../../src/home/lib/meta/run-settlement.mjs';
import { PUBLISH_CONFLICT, publishRunBytesOnce } from '../../src/home/lib/publish-once.mjs';
import { publishRunId, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import {
  closeRegisteredRunSettlement, closeRunSettlement, recordSettlementClose, sealRunSettlement,
  SETTLEMENT_INTEGRITY, settleRun,
} from '../../src/home/lib/runner/run-settlement-seal.mjs';
import { withTempTree } from '../temp-tree.mjs';

const RUN_ID = '12345678-9abc-4def-8abc-123456789abc';
const OTHER_RUN_ID = '23456789-abcd-4efa-9bcd-23456789abcd';

function facts(runId = RUN_ID) {
  return {
    version: 1,
    runId,
    orderId: 'OW-098',
    phase: '7.4',
    agent: 'codex',
    repositoryIdentity: { version: 1, gitCommonDir: '/repo/.git', rootCommits: [], reason: null },
    registeredAt: '2026-12-02T09:00:00.000Z',
    finishedAt: '2026-12-02T09:01:00.000Z',
    lifecycle: 'terminal',
    outcome: 'FAIL',
    outcomeReason: null,
    endCause: 'completed',
    endCauseReason: null,
    recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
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
  };
}

function withAttempt(work, registration = 'recorded') {
  return withTempTree('run-settlement-seal-', (root) => {
    const name = registration === 'legacy' ? '2026-12-02_090000_slug' : '2026-12-02_090000.rid1_slug';
    const runDir = path.join(root, 'project', name);
    fs.mkdirSync(runDir, { recursive: true });
    if (registration === 'recorded') publishRunId(runDir, RUN_ID);
    return work(runDir);
  });
}

test('seals the built bytes and settles them unchanged on repeated calls', () => withAttempt((runDir) => {
  const sealFile = path.join(runDir, SETTLEMENT_SEAL_FILE);
  const settlementFile = path.join(runDir, SETTLEMENT_FILE);
  assert.deepEqual(sealRunSettlement(runDir, facts()), { outcome: 'sealed' });
  const sealed = fs.readFileSync(sealFile);
  assert.deepEqual(sealed, settlementBytes(buildSettlementV1(facts())));
  assert.equal(fs.existsSync(settlementFile), false);

  assert.deepEqual(settleRun(runDir), { outcome: 'published' });
  assert.deepEqual(fs.readFileSync(settlementFile), sealed);
  assert.deepEqual(settleRun(runDir), { outcome: 'existing' });
  assert.deepEqual(fs.readFileSync(settlementFile), sealed);
  assert.deepEqual(fs.readFileSync(sealFile), sealed);
}));

test('D19 retries preserve even noncanonical JSON formatting in the seal', () => withAttempt((runDir) => {
  const bytes = Buffer.from(` ${JSON.stringify(buildSettlementV1(facts()))}\r\n`, 'utf8');
  const sealFile = path.join(runDir, SETTLEMENT_SEAL_FILE);
  const settlementFile = path.join(runDir, SETTLEMENT_FILE);
  publishRunBytesOnce(sealFile, bytes);

  assert.deepEqual(settleRun(runDir), { outcome: 'published' });
  assert.deepEqual(settleRun(runDir), { outcome: 'existing' });
  assert.deepEqual(fs.readFileSync(settlementFile), bytes);
  assert.deepEqual(fs.readFileSync(sealFile), bytes);
}));

test('sealing the same facts again returns already_sealed', () => withAttempt((runDir) => {
  assert.deepEqual(sealRunSettlement(runDir, facts()), { outcome: 'sealed' });
  const file = path.join(runDir, SETTLEMENT_SEAL_FILE);
  const bytes = fs.readFileSync(file);
  assert.deepEqual(sealRunSettlement(runDir, facts()), { outcome: 'already_sealed' });
  assert.deepEqual(fs.readFileSync(file), bytes);
}));

test('sealing different facts leaves the first seal untouched', () => withAttempt((runDir) => {
  sealRunSettlement(runDir, facts());
  const file = path.join(runDir, SETTLEMENT_SEAL_FILE);
  const bytes = fs.readFileSync(file);
  assert.throws(() => sealRunSettlement(runDir, { ...facts(), outcome: 'OK' }), { code: PUBLISH_CONFLICT });
  assert.deepEqual(fs.readFileSync(file), bytes);
}));

for (const registration of ['legacy', 'missing']) {
  test(`sealing rejects ${registration} registration without writing files`, () => withAttempt((runDir) => {
    assert.throws(() => sealRunSettlement(runDir, facts()), /Recorded run ID required/);
    assert.deepEqual(fs.readdirSync(runDir), []);
  }, registration));
}

test('a damaged registration prevents both sealing and settling', () => withAttempt((runDir) => {
  const registration = path.join(runDir, RUN_ID_FILE);
  fs.writeFileSync(registration, 'invalid', 'utf8');
  assert.throws(() => sealRunSettlement(runDir, facts()), /Recorded run ID required.*invalid/);
  assert.deepEqual(fs.readdirSync(runDir), [RUN_ID_FILE]);

  const sealFile = path.join(runDir, SETTLEMENT_SEAL_FILE);
  const bytes = settlementBytes(buildSettlementV1(facts()));
  publishRunBytesOnce(sealFile, bytes);
  assert.throws(() => settleRun(runDir), {
    code: SETTLEMENT_INTEGRITY,
    message: /Recorded run ID required.*invalid/,
  });
  assert.equal(fs.existsSync(path.join(runDir, SETTLEMENT_FILE)), false);
  assert.deepEqual(fs.readFileSync(sealFile), bytes);
}, 'missing'));

test('sealing facts for another run ID writes nothing', () => withAttempt((runDir) => {
  assert.throws(() => sealRunSettlement(runDir, facts(OTHER_RUN_ID)), /runId does not match/);
  assert.deepEqual(fs.readdirSync(runDir), [RUN_ID_FILE]);
}));

test('settling an attempt with neither artifact returns unsealed and writes nothing', () => withAttempt((runDir) => {
  assert.deepEqual(settleRun(runDir), { outcome: 'unsealed' });
  assert.deepEqual(fs.readdirSync(runDir), [RUN_ID_FILE]);
}));

for (const [label, bytes, reason] of [
  ['invalid JSON', Buffer.from('not JSON', 'utf8'), /JSON/],
  ['another run ID', settlementBytes(buildSettlementV1(facts(OTHER_RUN_ID))), /runId does not match/],
]) {
  test(`settling a seal with ${label} fails without publishing`, () => withAttempt((runDir) => {
    const file = path.join(runDir, SETTLEMENT_SEAL_FILE);
    publishRunBytesOnce(file, bytes);
    assert.throws(() => settleRun(runDir), { code: SETTLEMENT_INTEGRITY, message: reason });
    assert.equal(fs.existsSync(path.join(runDir, SETTLEMENT_FILE)), false);
    assert.deepEqual(fs.readFileSync(file), bytes);
  }));

  test(`without a seal, settling rejects an existing settlement with ${label}`, () => withAttempt((runDir) => {
    const file = path.join(runDir, SETTLEMENT_FILE);
    publishRunBytesOnce(file, bytes);
    assert.throws(() => settleRun(runDir), { code: SETTLEMENT_INTEGRITY, message: reason });
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.equal(fs.existsSync(path.join(runDir, SETTLEMENT_SEAL_FILE)), false);
  }));
}

test('a different published settlement conflicts and both artifacts remain untouched', () => withAttempt((runDir) => {
  sealRunSettlement(runDir, facts());
  const sealFile = path.join(runDir, SETTLEMENT_SEAL_FILE);
  const sealed = fs.readFileSync(sealFile);
  const settlementFile = path.join(runDir, SETTLEMENT_FILE);
  const existing = settlementBytes(buildSettlementV1({ ...facts(), outcome: 'OK' }));
  publishRunBytesOnce(settlementFile, existing);

  assert.throws(() => settleRun(runDir), { code: PUBLISH_CONFLICT });
  assert.deepEqual(fs.readFileSync(settlementFile), existing);
  assert.deepEqual(fs.readFileSync(sealFile), sealed);
}));

test('without a seal, settling accepts a valid existing settlement for the recorded run', () => withAttempt((runDir) => {
  const file = path.join(runDir, SETTLEMENT_FILE);
  const bytes = settlementBytes(buildSettlementV1(facts()));
  publishRunBytesOnce(file, bytes);

  assert.deepEqual(settleRun(runDir), { outcome: 'existing' });
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.equal(fs.existsSync(path.join(runDir, SETTLEMENT_SEAL_FILE)), false);
}));

function closeObservations() {
  return {
    finishedAt: '2026-12-04T13:50:00.000Z',
    endCause: 'completed',
    recoveryDecision: { disposition: 'reserved', childRunId: OTHER_RUN_ID, reason: null },
    reply: 'Reply text\r\nwith trailing whitespace \n',
  };
}

test('records the exact close observations for the recorded attempt and accepts an identical retry', () =>
  withAttempt((runDir) => {
    const observations = closeObservations();
    const file = path.join(runDir, SETTLEMENT_CLOSE_FILE);
    assert.deepEqual(recordSettlementClose(runDir, observations), { outcome: 'recorded' });
    const bytes = fs.readFileSync(file);
    assert.deepEqual(parseSettlementCloseBytes(bytes), {
      ...observations, version: 1, runId: RUN_ID, endCauseReason: null,
    });
    assert.deepEqual(recordSettlementClose(runDir, closeObservations()), { outcome: 'already_recorded' });
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.deepEqual(fs.readdirSync(runDir).sort(), [RUN_ID_FILE, SETTLEMENT_CLOSE_FILE]);
  }));

test('records an unknown end cause with not_proven and preserves a null reply', () => withAttempt((runDir) => {
  const observations = { ...closeObservations(), finishedAt: null, endCause: null, reply: null };
  assert.deepEqual(recordSettlementClose(runDir, observations), { outcome: 'recorded' });
  const bytes = fs.readFileSync(path.join(runDir, SETTLEMENT_CLOSE_FILE));
  assert.deepEqual(parseSettlementCloseBytes(bytes), {
    ...observations, version: 1, runId: RUN_ID, endCauseReason: 'not_proven',
  });
}));

test('different close observations conflict and preserve the original bytes', () => withAttempt((runDir) => {
  const observations = closeObservations();
  recordSettlementClose(runDir, observations);
  const file = path.join(runDir, SETTLEMENT_CLOSE_FILE);
  const bytes = fs.readFileSync(file);

  assert.throws(() => recordSettlementClose(runDir, { ...observations, reply: '' }), { code: PUBLISH_CONFLICT });
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(fs.readdirSync(runDir).sort(), [RUN_ID_FILE, SETTLEMENT_CLOSE_FILE]);
}));

for (const registration of ['legacy', 'missing']) {
  test(`recording close observations rejects ${registration} registration without writing files`, () =>
    withAttempt((runDir) => {
      assert.throws(() => recordSettlementClose(runDir, closeObservations()), /Recorded run ID required/);
      assert.deepEqual(fs.readdirSync(runDir), []);
    }, registration));
}

test('invalid close observations fail before publishing', () => withAttempt((runDir) => {
  const runIdFile = path.join(runDir, RUN_ID_FILE);
  const registration = fs.readFileSync(runIdFile);
  assert.throws(() => recordSettlementClose(runDir, { ...closeObservations(), reply: undefined }), /reply/);
  assert.deepEqual(fs.readdirSync(runDir), [RUN_ID_FILE]);
  assert.deepEqual(fs.readFileSync(runIdFile), registration);
}));

const settlementRegistration = buildRunRegistrationV1({
  version: 1,
  runId: RUN_ID,
  settlementGeneration: 1,
  orderId: 'OW-098',
  phase: '7.4e5',
  agent: 'codex-build',
  registeredAt: '2026-12-04T13:40:00.000Z',
  requestedModel: 'test-model',
  requestedModelSource: 'family',
  repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
});
const settlementObservations = {
  finishedAt: '2026-12-04T13:55:00.000Z',
  endCause: 'completed',
  recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
};

for (const [label, result] of [
  ['absent marker', { markerFact: { kind: 'absent' }, registration: settlementRegistration }],
  ['unchecked registration', settlementRegistration],
  ['unknown marker value', { markerFact: { kind: 'present', value: null }, registration: settlementRegistration }],
  ['missing registration', { markerFact: { kind: 'present', value: 1 }, registration: null }],
  ['other generation', { markerFact: { kind: 'present', value: 2 },
    registration: { ...settlementRegistration, settlementGeneration: 2 } }],
  ['another recorded run ID', { markerFact: { kind: 'present', value: 1 },
    registration: { ...settlementRegistration, runId: OTHER_RUN_ID } }],
]) {
  test(`pre-read close rejects ${label} without writing files`, () => withAttempt((runDir) => {
    markAttempt(runDir, settlementRegistration);
    const snapshot = () => fs.readdirSync(runDir).sort().map((name) => [name, fs.readFileSync(path.join(runDir, name))]);
    const before = snapshot();
    assert.throws(() => closeRegisteredRunSettlement(runDir, result, settlementObservations),
      { code: SETTLEMENT_INTEGRITY });
    assert.deepEqual(snapshot(), before);
  }));
}

function writeStatusMarker(runDir, generation) {
  fs.writeFileSync(path.join(runDir, 'status.json'),
    JSON.stringify({ status: 'OK', [SETTLEMENT_GENERATION_STATUS_KEY]: generation }), 'utf8');
}

function markAttempt(runDir, registration) {
  writeStatusMarker(runDir, registration.settlementGeneration);
  fs.writeFileSync(path.join(runDir, RUN_REGISTRATION_FILE), runRegistrationBytes(registration));
}

test('a legacy close returns unmarked without writing files', () => withAttempt((runDir) => {
  fs.writeFileSync(path.join(runDir, 'status.json'), '{"status":"OK"}', 'utf8');
  const entries = fs.readdirSync(runDir);
  const result = closeRunSettlement(runDir, settlementObservations);
  assert.deepEqual(result, { outcome: 'unmarked' });
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(fs.readdirSync(runDir), entries);
}, 'legacy'));

test('a marked close seals and publishes registration facts', () => withAttempt((runDir) => {
  markAttempt(runDir, settlementRegistration);
  fs.writeFileSync(path.join(runDir, 'meta.json'), '{"status":"OK","agent":"other","phase":"other"}', 'utf8');
  // The D20 entry point gains close-record checks in 7.4e8.
  fs.writeFileSync(path.join(runDir, SETTLEMENT_CLOSE_FILE), '{', 'utf8');
  const result = closeRunSettlement(runDir, settlementObservations);
  assert.deepEqual(result, { outcome: 'settled', seal: 'sealed', settlement: 'published' });
  assert.ok(Object.isFrozen(result));

  const bytes = fs.readFileSync(path.join(runDir, SETTLEMENT_FILE));
  assert.deepEqual(bytes, fs.readFileSync(path.join(runDir, SETTLEMENT_SEAL_FILE)));
  const settlement = parseSettlementBytes(bytes);
  assert.equal(settlement.version, 2);
  for (const key of ['runId', 'orderId', 'phase', 'agent', 'repositoryIdentity', 'registeredAt']) {
    assert.deepEqual(settlement[key], settlementRegistration[key], key);
  }
  for (const [field, value] of Object.entries(settlementObservations)) {
    assert.deepEqual(settlement[field], value, field);
  }
  assert.equal(settlement.outcome, 'OK');
  assert.equal(settlement.model.requested, settlementRegistration.requestedModel);
  assert.equal(settlement.model.requestedSource, settlementRegistration.requestedModelSource);
  assert.equal(fs.readFileSync(path.join(runDir, SETTLEMENT_CLOSE_FILE), 'utf8'), '{');
}));

test('a repeat v2 close ignores changed observations and never rereads witnesses', (t) => withAttempt((runDir) => {
  markAttempt(runDir, settlementRegistration);
  const metaFile = path.join(runDir, 'meta.json');
  fs.writeFileSync(metaFile, '{"status":"OK"}', 'utf8');
  closeRunSettlement(runDir, settlementObservations);
  const settlementFile = path.join(runDir, SETTLEMENT_FILE);
  const bytes = fs.readFileSync(settlementFile);
  fs.unlinkSync(metaFile);
  const deliveryFiles = ['send-evidence.json', 'delivery-origin.json'].map((file) => path.join(runDir, file));
  for (const file of deliveryFiles) fs.writeFileSync(file, '{', 'utf8');

  const readMock = t.mock.method(fs, 'readFileSync');
  const result = closeRunSettlement(runDir, { finishedAt: 'invalid but ignored', endCause: 'manual_stop' });
  assert.ok(readMock.mock.calls.every(({ arguments: [file] }) => file !== metaFile && !deliveryFiles.includes(file)), 'replay must skip facts collection');
  readMock.mock.restore();
  assert.deepEqual(result, { outcome: 'settled', seal: 'already_sealed', settlement: 'existing' });
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(fs.readFileSync(settlementFile), bytes);
  assert.deepEqual(fs.readFileSync(path.join(runDir, SETTLEMENT_SEAL_FILE)), bytes);
  assert.equal(fs.existsSync(path.join(runDir, 'delivery-integrity.json')), false);
}));

for (const [label, generation, registrationBytes] of [
  ['registration for another run', 1, runRegistrationBytes({ ...settlementRegistration, runId: OTHER_RUN_ID })],
  ['broken registration JSON', 1, Buffer.from('{', 'utf8')],
  ['status marker alone', 1, null],
  ['unknown generation', 2, runRegistrationBytes({ ...settlementRegistration, settlementGeneration: 2 })],
  ['unknown registration version', 1, Buffer.from('{"version":2}', 'utf8')],
]) {
  test(`rejects ${label} without writing files`, () => withAttempt((runDir) => {
    writeStatusMarker(runDir, generation);
    if (registrationBytes !== null) fs.writeFileSync(path.join(runDir, RUN_REGISTRATION_FILE), registrationBytes);
    const entries = fs.readdirSync(runDir).sort();

    assert.throws(() => closeRunSettlement(runDir, settlementObservations), { code: SETTLEMENT_INTEGRITY });
    assert.deepEqual(fs.readdirSync(runDir).sort(), entries);
  }));
}

test('rejects unreadable registration without writing files', () => withAttempt((runDir) => {
  writeStatusMarker(runDir, 1);
  fs.mkdirSync(path.join(runDir, RUN_REGISTRATION_FILE));
  const entries = fs.readdirSync(runDir).sort();
  assert.throws(() => closeRunSettlement(runDir, settlementObservations), { code: SETTLEMENT_INTEGRITY });
  assert.deepEqual(fs.readdirSync(runDir).sort(), entries);
}));

test('validates first-close observations before writing any file', () => withAttempt((runDir) => {
  markAttempt(runDir, settlementRegistration);
  const entries = fs.readdirSync(runDir).sort();
  assert.throws(() => closeRunSettlement(runDir, { ...settlementObservations, finishedAt: 'invalid' }),
    { name: 'TypeError', message: /finishedAt/ });
  assert.deepEqual(fs.readdirSync(runDir).sort(), entries);
}));

test('a marked close republishes exact seal bytes when settlement is missing', () => withAttempt((runDir) => {
  markAttempt(runDir, settlementRegistration);
  const bytes = Buffer.from(` ${JSON.stringify(buildSettlementV1(facts()))}\r\n`, 'utf8');
  publishRunBytesOnce(path.join(runDir, SETTLEMENT_SEAL_FILE), bytes);

  const result = closeRunSettlement(runDir, settlementObservations);
  assert.deepEqual(result, { outcome: 'settled', seal: 'already_sealed', settlement: 'published' });
  assert.deepEqual(fs.readFileSync(path.join(runDir, SETTLEMENT_FILE)), bytes);
}));

test('a marked close propagates a settlement integrity error from a damaged seal', () => withAttempt((runDir) => {
  markAttempt(runDir, settlementRegistration);
  publishRunBytesOnce(path.join(runDir, SETTLEMENT_SEAL_FILE), Buffer.from('{', 'utf8'));
  const entries = fs.readdirSync(runDir).sort();

  assert.throws(() => closeRunSettlement(runDir, settlementObservations), { code: SETTLEMENT_INTEGRITY });
  assert.deepEqual(fs.readdirSync(runDir).sort(), entries);
}));
