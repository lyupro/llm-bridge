/** Exercises OW-098 D32/D33 first seals through close and gated repair. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ATTEMPT_OWNER_FILE, attemptOwnerBytes } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { SETTLEMENT_GENERATION_STATUS_KEY } from '../../src/home/lib/meta/run-registration-reader.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import {
  buildSettlementV1, parseSettlementBytes, SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE,
} from '../../src/home/lib/meta/run-settlement.mjs';
import { deliveryOriginRecord, publishDeliveryOrigin } from '../../src/home/lib/runner/delivery-origin.mjs';
import { closeWorkerAttempt } from '../../src/home/lib/runner/run-attempt-close.mjs';
import { setWorkerDir } from '../../src/home/lib/runner/run-context.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { recordSettlementClose } from '../../src/home/lib/runner/run-settlement-seal.mjs';
import { publishSendEvidence } from '../../src/home/lib/runner/send-evidence.mjs';
import { repairSettlementUnderGate } from '../../src/home/lib/runner/settlement-repair.mjs';
import { DEAD_PID } from '../meta/test-fixtures.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = '12345678-9abc-4def-8abc-123456789abc';
const predecessorRunId = '23456789-abcd-4efa-9bcd-23456789abcd';
const originRunId = '34567890-abcd-4efa-9bcd-34567890abcd';
const threadId = 'frozen-codex-thread';
const registration = {
  version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.5e2', agent: 'codex-build',
  repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
  registeredAt: '2026-12-10T17:35:00.000Z', requestedModel: 'test-model', requestedModelSource: 'family',
};
const finishedAt = '2026-12-10T17:36:00.000Z';
const recoveryDecision = { disposition: 'not_applicable', childRunId: null, reason: null };
const reply = 'Résumé ✓';
const evidence = { status: 'completed', stdinSha256: 'a'.repeat(64), bytes: 42 };
const taskBodySha256 = 'b'.repeat(64);
const integrityFile = 'delivery-integrity.json';
const read = (dir, file) => fs.readFileSync(path.join(dir, file));
const write = (dir, file, value) => fs.writeFileSync(path.join(dir, file), value, 'utf8');
const exists = (dir, file) => fs.existsSync(path.join(dir, file));
const dead = { kill: () => { throw Object.assign(new Error('departed'), { code: 'ESRCH' }); } };

function makeAttempt(root, name, { continuation = false, endCause = 'completed' } = {}) {
  const dir = path.join(root, `2026-12-10_173500.rid1_${name}`);
  fs.mkdirSync(dir);
  publishRunId(dir, runId);
  write(dir, RUN_REGISTRATION_FILE, runRegistrationBytes(registration));
  write(dir, ATTEMPT_OWNER_FILE, attemptOwnerBytes({
    version: 1, runId, generation: 2, updatedAt: registration.registeredAt, handoff: null,
    owner: { role: 'worker', pid: DEAD_PID, processStartedAt: Date.parse(registration.registeredAt) },
  }));
  const verdict = { status: endCause === 'pre_start_refusal' ? 'FAIL' : 'OK', finished_at: finishedAt };
  write(dir, 'meta.json', JSON.stringify(verdict));
  write(dir, 'status.json', JSON.stringify({
    ...verdict, state: verdict.status === 'OK' ? 'finished' : 'aborted_pre_start',
    [SETTLEMENT_GENERATION_STATUS_KEY]: 1,
    ...(continuation ? { resumed_from: '../predecessor-is-absent' } : {}),
  }));
  const gate = { gated: true, runDir: dir, runId };
  const observations = { finishedAt, endCause, recoveryDecision };
  return {
    dir,
    freeze: () => recordSettlementClose(dir, { ...observations, reply }),
    repair: () => repairSettlementUnderGate(dir, gate, { identityOptions: dead }),
    close: () => {
      setWorkerDir(dir);
      try {
        return closeWorkerAttempt(dir, { reply, observations, gate });
      } finally {
        setWorkerDir(null);
      }
    },
  };
}

function seedOrigin(dir) {
  const record = deliveryOriginRecord({
    expected: { ...registration, threadId }, predecessorRunId,
    resolution: { kind: 'proven', originRunId, originSendEvidenceSha256: 'c'.repeat(64) },
  });
  assert.equal(publishDeliveryOrigin({ runDir: dir, record }).outcome, 'published');
}

function historicalSeal() {
  const { orderId, phase, agent, repositoryIdentity, registeredAt, requestedModel, requestedModelSource } = registration;
  const record = buildSettlementV1({
    version: 1, runId, orderId, phase, agent, repositoryIdentity, registeredAt, finishedAt,
    lifecycle: 'terminal', outcome: 'OK', outcomeReason: null, endCause: 'completed', endCauseReason: null,
    recoveryDecision,
    artifacts: {
      task: { path: 'task.md', sha256: null, reason: 'absent' },
      report: { path: 'report.md', sha256: null, reason: 'absent' },
    },
    delivery: {
      stdinSha256: null, taskBodySha256: null, bodyIncludedAndWriteCompleted: null,
      resumedFromRunId: null, reason: 'not_captured',
    },
    model: {
      served: null, servedSource: null, servedReason: 'not_reported',
      requested: requestedModel, requestedSource: requestedModelSource,
    },
  });
  return Buffer.from(` ${JSON.stringify(record)}\r\n`, 'utf8');
}

test('repair creates a valid v2 first seal from a frozen close and the completed send', () =>
  withTempTree('settlement-v2-frozen-', (root) => {
    const attempt = makeAttempt(root, 'frozen');
    const { dir } = attempt;
    assert.deepEqual(attempt.freeze(), { outcome: 'recorded' });
    assert.equal(publishSendEvidence({ runDir: dir, send: evidence, taskBodySha256 }).outcome, 'published');
    assert.equal(exists(dir, SETTLEMENT_SEAL_FILE), false);
    assert.deepEqual(attempt.repair(), { outcome: 'settled' });
    const seal = read(dir, SETTLEMENT_SEAL_FILE);
    assert.deepEqual(read(dir, SETTLEMENT_FILE), seal);
    const receipt = parseSettlementBytes(seal);
    assert.equal(receipt.version, 2);
    assert.deepEqual(receipt.delivery, {
      stdinSha256: evidence.stdinSha256, taskBodySha256, bodyIncludedAndWriteCompleted: true,
      resumedFromRunId: null, resumeLinkReason: null, reason: null,
    });
    assert.deepEqual(receipt.model, {
      served: null, servedSource: null, servedReason: 'not_reported',
      requested: registration.requestedModel, requestedSource: registration.requestedModelSource,
    });
    assert.equal(exists(dir, integrityFile), false);
  }));

test('repair republishes a historical v1 seal verbatim despite corrupt delivery witnesses', () =>
  withTempTree('settlement-v2-historical-', (root) => {
    const attempt = makeAttempt(root, 'historical');
    const { dir } = attempt;
    const seal = historicalSeal();
    write(dir, SETTLEMENT_SEAL_FILE, seal);
    write(dir, 'send-evidence.json', '{');
    write(dir, 'delivery-origin.json', '{');
    assert.equal(exists(dir, SETTLEMENT_FILE), false);
    assert.deepEqual(attempt.repair(), { outcome: 'receipted' });
    assert.deepEqual(read(dir, SETTLEMENT_FILE), seal);
    assert.deepEqual(read(dir, SETTLEMENT_SEAL_FILE), seal);
    assert.equal(exists(dir, integrityFile), false);
  }));

test('normal close and frozen-close repair produce identical v2 bytes for the same continuation', () =>
  withTempTree('settlement-v2-parity-', (root) => {
    const normal = makeAttempt(root, 'normal', { continuation: true });
    const frozen = makeAttempt(root, 'frozen', { continuation: true });
    for (const { dir } of [normal, frozen]) {
      write(dir, 'worker.json', JSON.stringify({ resume: { thread_id: threadId } }));
      seedOrigin(dir);
      assert.equal(publishSendEvidence({ runDir: dir, send: evidence, taskBodySha256: null }).outcome, 'published');
    }
    assert.equal(normal.close().settlement, 'settled');
    assert.deepEqual(frozen.freeze(), { outcome: 'recorded' });
    assert.deepEqual(frozen.repair(), { outcome: 'settled' });
    const bytes = read(normal.dir, SETTLEMENT_FILE);
    const receipt = parseSettlementBytes(bytes);
    assert.equal(receipt.version, 2);
    assert.equal(receipt.delivery.resumedFromRunId, originRunId);
    assert.equal(receipt.delivery.stdinSha256, evidence.stdinSha256);
    assert.deepEqual(read(frozen.dir, SETTLEMENT_FILE), bytes);
    assert.deepEqual(read(frozen.dir, SETTLEMENT_SEAL_FILE), read(normal.dir, SETTLEMENT_SEAL_FILE));
  }));

test('a conflicting second send immediately followed by repair rejects the parsing winner', () =>
  withTempTree('settlement-v2-send-conflict-', (root) => {
    const attempt = makeAttempt(root, 'conflict');
    const { dir } = attempt;
    attempt.freeze();
    const input = { runDir: dir, send: evidence, taskBodySha256 };
    assert.equal(publishSendEvidence(input).outcome, 'published');
    assert.equal(publishSendEvidence(input).outcome, 'existing');
    assert.equal(publishSendEvidence({ ...input, send: { status: 'unknown' } }).outcome, 'conflict');
    assert.deepEqual(attempt.repair(), { outcome: 'settled' });
    assert.deepEqual(parseSettlementBytes(read(dir, SETTLEMENT_FILE)).delivery, {
      stdinSha256: null, taskBodySha256: null, bodyIncludedAndWriteCompleted: null,
      resumedFromRunId: null, resumeLinkReason: null, reason: 'integrity_rejected',
    });
    const record = { version: 1, runId, rejected: [{ file: 'send-evidence.json', reason: 'publication-conflict' }] };
    assert.equal(read(dir, integrityFile).toString('utf8'), `${JSON.stringify(record)}\n`);
  }));

test('a frozen pre-start refusal proves that a missing send was not attempted', () =>
  withTempTree('settlement-v2-refused-', (root) => {
    const attempt = makeAttempt(root, 'refused', { endCause: 'pre_start_refusal' });
    attempt.freeze();
    assert.deepEqual(attempt.repair(), { outcome: 'settled' });
    assert.equal(parseSettlementBytes(read(attempt.dir, SETTLEMENT_FILE)).delivery.reason, 'not_attempted');
    assert.equal(exists(attempt.dir, integrityFile), false);
  }));

test('repair after an interrupted seal repeats the diagnostic byte for byte', (t) =>
  withTempTree('settlement-v2-diagnostic-repeat-', (root) => {
    const attempt = makeAttempt(root, 'repeat', { continuation: true });
    const { dir } = attempt;
    attempt.freeze();
    write(dir, 'send-evidence.json', '{');
    write(dir, 'delivery-origin.json', '{');
    const linkSync = fs.linkSync;
    const mock = t.mock.method(fs, 'linkSync', (source, target) => {
      if (target === path.join(dir, SETTLEMENT_SEAL_FILE)) throw new Error('injected seal interruption');
      return linkSync(source, target);
    });
    try {
      assert.throws(attempt.repair, /injected seal interruption/);
    } finally {
      mock.mock.restore();
    }
    const first = read(dir, integrityFile);
    const rejected = [
      { file: 'send-evidence.json', reason: 'json' },
      { file: 'delivery-origin.json', reason: 'json' },
    ];
    assert.equal(first.toString('utf8'), `${JSON.stringify({ version: 1, runId, rejected })}\n`);
    assert.deepEqual(attempt.repair(), { outcome: 'settled' });
    assert.deepEqual(read(dir, integrityFile), first);
    assert.equal(exists(dir, 'stderr.log'), false);
  }));

test('a diagnostic conflict preserves the original diagnostic, logs the conflict and allows sealing', () =>
  withTempTree('settlement-v2-diagnostic-conflict-', (root) => {
    const attempt = makeAttempt(root, 'conflict');
    const { dir } = attempt;
    attempt.freeze();
    write(dir, 'send-evidence.json', '{');
    write(dir, integrityFile, '{}\n');
    assert.deepEqual(attempt.repair(), { outcome: 'settled' });
    assert.equal(read(dir, integrityFile).toString('utf8'), '{}\n');
    assert.match(read(dir, 'stderr.log').toString('utf8'), /delivery-integrity\.json: Publication conflict/);
    assert.equal(parseSettlementBytes(read(dir, SETTLEMENT_FILE)).delivery.reason, 'integrity_rejected');
  }));

test('an unreadable frozen worker thread is logged without rejecting the origin', () =>
  withTempTree('settlement-v2-no-worker-', (root) => {
    const attempt = makeAttempt(root, 'no-worker', { continuation: true });
    const { dir } = attempt;
    attempt.freeze();
    seedOrigin(dir);
    assert.deepEqual(attempt.repair(), { outcome: 'settled' });
    assert.equal(parseSettlementBytes(read(dir, SETTLEMENT_FILE)).delivery.resumedFromRunId, originRunId);
    assert.equal(exists(dir, integrityFile), false);
    assert.match(read(dir, 'stderr.log').toString('utf8'), /frozen worker thread unreadable/);
  }));
