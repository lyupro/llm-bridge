/** Guards OW-098 D35 attempt fields for published and unpublished run rows. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildRunRegistrationV1, RUN_REGISTRATION_FILE, runRegistrationBytes,
} from '../../src/home/lib/meta/run-registration-record.mjs';
import { readRowAttempt } from '../../src/home/lib/meta/run-row-attempt.mjs';
import {
  buildSettlementV1, SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE, settlementBytes,
} from '../../src/home/lib/meta/run-settlement.mjs';
import { publishRunBytesOnce } from '../../src/home/lib/publish-once.mjs';
import { readPublishedSettlement } from '../../src/home/lib/runner/published-settlement.mjs';
import { publishRunId, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { closeRunSettlement, settleRun } from '../../src/home/lib/runner/run-settlement-seal.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const RUN_ID = '12345678-9abc-4def-8abc-123456789abc';
const REGISTERED_AT = '2026-12-10T21:40:00.000Z';
const REPOSITORY_IDENTITY = { version: 1, gitCommonDir: '/repo/.git', rootCommits: ['a'.repeat(40)], reason: null };
const LEGACY_IDENTITY = { version: null, gitCommonDir: null, rootCommits: null, reason: 'legacy' };
const OBSERVATIONS = {
  finishedAt: '2026-12-10T21:41:00.000Z',
  endCause: 'completed',
  recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
};
const STATUS = { state: 'finished', status: 'OK', order_id: ' fallback-order ' };

function makeAttempt(t, marked) {
  const projectDir = makeTempTree('run-row-attempt-');
  t.after(() => removeTempTree(projectDir));
  const runDir = path.join(projectDir, marked ? '2026-12-10_214000.rid1_run' : '2026-12-10_214000_run');
  fs.mkdirSync(runDir);
  const status = marked ? { ...STATUS, settlement_generation: 1 } : STATUS;
  fs.writeFileSync(path.join(runDir, 'status.json'), JSON.stringify(status), 'utf8');
  fs.writeFileSync(path.join(runDir, 'meta.json'), '{"status":"OK"}', 'utf8');
  if (marked) {
    publishRunId(runDir, RUN_ID);
    const registration = buildRunRegistrationV1({
      version: 1, runId: RUN_ID, settlementGeneration: 1, orderId: null, phase: '7.7c1', agent: 'codex',
      registeredAt: REGISTERED_AT, requestedModel: 'test-model', requestedModelSource: 'family',
      repositoryIdentity: REPOSITORY_IDENTITY,
    });
    fs.writeFileSync(path.join(runDir, RUN_REGISTRATION_FILE), runRegistrationBytes(registration));
  }
  return { runDir, status, liveness: null };
}

function publishV1(runDir) {
  const record = buildSettlementV1({
    version: 1, runId: RUN_ID, orderId: 'published-order', phase: '7.7c1', agent: 'codex',
    repositoryIdentity: REPOSITORY_IDENTITY, registeredAt: REGISTERED_AT, ...OBSERVATIONS,
    lifecycle: 'terminal', outcome: 'FAIL', outcomeReason: null, endCauseReason: null,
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
  publishRunBytesOnce(path.join(runDir, SETTLEMENT_SEAL_FILE), settlementBytes(record));
  assert.deepEqual(settleRun(runDir), { outcome: 'published' });
}

for (const version of [1, 2]) {
  test(`takes all attempt fields from a published v${version} settlement`, (t) => {
    const attempt = makeAttempt(t, true);
    const { runDir } = attempt;
    if (version === 1) publishV1(runDir);
    else assert.equal(closeRunSettlement(runDir, OBSERVATIONS).outcome, 'settled');
    fs.writeFileSync(path.join(runDir, RUN_REGISTRATION_FILE), '{broken', 'utf8');

    const { record } = readPublishedSettlement(runDir);
    assert.equal(record.version, version);
    const { runId, orderId, lifecycle, outcome, outcomeReason, endCause, repositoryIdentity } = record;
    const read = t.mock.method(fs, 'readFileSync');

    const row = readRowAttempt({ ...attempt, liveness: { state: 'running' } });

    assert.deepEqual(row, { schema: 1, runId, orderId, lifecycle, outcome, outcomeReason, endCause, repositoryIdentity });
    assert.deepEqual(row.repositoryIdentity, REPOSITORY_IDENTITY);
    assert.ok(Object.isFrozen(row));
    assert.equal(read.mock.calls.filter(({ arguments: [file] }) => file === path.join(runDir, SETTLEMENT_FILE)).length, 1);
  });
}

test('reports invalid publication even with running liveness', (t) => {
  const attempt = makeAttempt(t, true);
  fs.writeFileSync(path.join(attempt.runDir, SETTLEMENT_FILE), '{broken', 'utf8');

  assert.deepEqual(readRowAttempt({ ...attempt, liveness: { state: 'running' } }), {
    schema: 1, runId: RUN_ID, orderId: 'fallback-order', lifecycle: 'indeterminate',
    outcome: null, outcomeReason: 'invalid', endCause: null, repositoryIdentity: LEGACY_IDENTITY,
  });
});

test('requires running liveness for a marked attempt without a publication', (t) => {
  const attempt = makeAttempt(t, true);
  const expected = {
    schema: 1, runId: RUN_ID, orderId: 'fallback-order', lifecycle: 'indeterminate',
    outcome: null, outcomeReason: 'closure_unproven', endCause: null, repositoryIdentity: LEGACY_IDENTITY,
  };

  assert.deepEqual(readRowAttempt({ ...attempt, liveness: { state: 'finished' } }), expected);
  assert.deepEqual(readRowAttempt({ ...attempt, liveness: { state: 'running' } }), {
    ...expected, lifecycle: 'in_flight', outcomeReason: 'not_terminal',
  });
});

test('uses legacy classification and ID for an unmarked attempt', (t) => {
  const { runId, ...row } = readRowAttempt(makeAttempt(t, false));

  assert.match(runId, /^legacy-v1-/);
  assert.deepEqual(row, {
    schema: 1, orderId: 'fallback-order', lifecycle: 'terminal', outcome: 'OK',
    outcomeReason: null, endCause: null, repositoryIdentity: LEGACY_IDENTITY,
  });
});

test('returns a null ID for a broken run-id.json', (t) => {
  const attempt = makeAttempt(t, true);
  fs.writeFileSync(path.join(attempt.runDir, RUN_ID_FILE), '{broken', 'utf8');

  assert.deepEqual(readRowAttempt(attempt), {
    schema: 1, runId: null, orderId: 'fallback-order', lifecycle: 'indeterminate',
    outcome: null, outcomeReason: 'conflict', endCause: null, repositoryIdentity: LEGACY_IDENTITY,
  });
});

test('keeps readable fields when the attempt ID reader throws', (t) => {
  const attempt = makeAttempt(t, false);
  const statSync = fs.statSync;
  t.mock.method(fs, 'statSync', (file, ...args) => {
    if (file === attempt.runDir) throw new Error('Cannot stat the run directory');
    return statSync(file, ...args);
  });

  assert.deepEqual(readRowAttempt(attempt), {
    schema: 1, runId: null, orderId: 'fallback-order', lifecycle: 'indeterminate',
    outcome: null, outcomeReason: 'unreadable', endCause: null, repositoryIdentity: LEGACY_IDENTITY,
  });
});
