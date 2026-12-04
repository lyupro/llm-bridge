/** Guards OW-098 D19 and D20 attempt binding and byte-for-byte publication retries. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { parseSettlementCloseBytes, SETTLEMENT_CLOSE_FILE } from '../../src/home/lib/meta/run-settlement-close.mjs';
import {
  buildSettlementV1, SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE, settlementBytes,
} from '../../src/home/lib/meta/run-settlement.mjs';
import { PUBLISH_CONFLICT, publishRunBytesOnce } from '../../src/home/lib/publish-once.mjs';
import { publishRunId, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import {
  recordSettlementClose, sealRunSettlement, SETTLEMENT_INTEGRITY, settleRun,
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
