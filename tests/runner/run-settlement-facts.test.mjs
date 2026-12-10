/** Verifies the OW-098 D20 evidence collected for a first settlement seal. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { buildRunRegistrationV1 } from '../../src/home/lib/meta/run-registration-record.mjs';
import { buildSettlement } from '../../src/home/lib/meta/run-settlement.mjs';
import { collectRunSettlementFacts } from '../../src/home/lib/runner/run-settlement-facts.mjs';
import { withTempTree } from '../temp-tree.mjs';

const registration = buildRunRegistrationV1({
  version: 1,
  runId: '12345678-9abc-4def-8abc-123456789abc',
  orderId: 'OW-098',
  phase: '7.4e5',
  agent: 'codex-build',
  repositoryIdentity: { version: 1, gitCommonDir: '/repo/.git', rootCommits: [], reason: null },
  registeredAt: '2026-12-04T13:50:00.000Z',
  settlementGeneration: 1,
  requestedModel: 'test-model',
  requestedModelSource: 'config',
});
const observations = {
  finishedAt: '2026-12-04T13:55:00.000Z',
  endCause: 'completed',
  recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
};

function collect(runDir, overrides) {
  const entries = fs.readdirSync(runDir).sort();
  const facts = collectRunSettlementFacts(runDir, { registration, ...observations, ...overrides });
  assert.deepEqual(fs.readdirSync(runDir).sort(), entries);
  assert.deepEqual(buildSettlement(facts), facts);
  return facts;
}

test('uses registration and closer observations even when worker and meta disagree', () =>
  withTempTree('run-settlement-facts-', (runDir) => {
    const conflicting = {
      runId: '23456789-abcd-4efa-9bcd-23456789abcd',
      orderId: 'OW-999',
      phase: 'different',
      agent: 'codex-review',
      repositoryIdentity: { ...registration.repositoryIdentity, gitCommonDir: '/other/.git' },
      registeredAt: '2026-12-03T13:50:00.000Z',
      requestedModel: 'different-model',
      requestedModelSource: 'family',
      finishedAt: null,
      endCause: 'manual_stop',
      recoveryDecision: null,
      status: 'FAIL',
    };
    fs.writeFileSync(path.join(runDir, 'worker.json'), JSON.stringify(conflicting), 'utf8');
    fs.writeFileSync(path.join(runDir, 'meta.json'), JSON.stringify(conflicting), 'utf8');

    const facts = collect(runDir);
    for (const field of ['runId', 'orderId', 'phase', 'agent', 'repositoryIdentity', 'registeredAt']) {
      assert.deepEqual(facts[field], registration[field], field);
    }
    for (const [field, value] of Object.entries(observations)) {
      assert.deepEqual(facts[field], value, field);
    }
    assert.equal(facts.version, 2);
    assert.equal(facts.lifecycle, 'terminal');
    assert.equal(facts.endCauseReason, null);
    assert.equal(facts.outcome, 'FAIL');
    assert.deepEqual(facts.delivery, {
      stdinSha256: null, taskBodySha256: null, bodyIncludedAndWriteCompleted: null,
      resumedFromRunId: null, resumeLinkReason: null, reason: 'not_captured',
    });
    assert.deepEqual(facts.model, {
      served: null, servedSource: null, servedReason: 'not_reported',
      requested: registration.requestedModel, requestedSource: registration.requestedModelSource,
    });
  }));

const DIRECTORY = Symbol('directory fixture');
for (const [label, meta, status, outcome, outcomeReason] of [
  ['absent meta', null, '{"status":"OK"}', null, 'absent'],
  ['invalid meta', '{', '{"status":"OK"}', null, 'invalid'],
  ['unreadable meta', DIRECTORY, '{"status":"OK"}', null, 'unreadable'],
  ['unrecognized meta status', '{"status":"UNKNOWN"}', '{"status":"OK"}', null, 'unrecognized'],
  ['conflicting statuses', '{"status":"OK"}', '{"status":"FAIL"}', null, 'conflict'],
  ['explicit null status', '{"status":"OK"}', '{"status":null}', null, 'conflict'],
  ['agreeing statuses', '{"status":"LIMIT"}', '{"status":"LIMIT"}', 'LIMIT', null],
  ['absent status record', '{"status":"OK"}', null, 'OK', null],
  ['invalid status record', '{"status":"OK"}', '{', 'OK', null],
  ['status record without a verdict', '{"status":"OK"}', '{"state":"finished"}', 'OK', null],
]) {
  test(`collects the outcome from ${label}`, () => withTempTree('run-settlement-facts-', (runDir) => {
    const metaFile = path.join(runDir, 'meta.json');
    if (meta === DIRECTORY) fs.mkdirSync(metaFile);
    else if (meta !== null) fs.writeFileSync(metaFile, meta, 'utf8');
    if (status !== null) fs.writeFileSync(path.join(runDir, 'status.json'), status, 'utf8');

    const facts = collect(runDir);
    assert.equal(facts.outcome, outcome);
    assert.equal(facts.outcomeReason, outcomeReason);
  }));
}

for (const [agent, report] of [['codex-review', 'review.json'], ['codex-build', 'report.md']]) {
  test(`hashes exact task and ${report} bytes for ${agent}`, () => withTempTree('run-settlement-facts-', (runDir) => {
    const contents = {
      'task.md': Buffer.from([0xef, 0xbb, 0xbf, 0x74, 0x0d, 0x0a]),
      'report.md': Buffer.from([0x72, 0x20, 0x0d, 0x0a]),
      'review.json': Buffer.from([0x7b, 0x7d, 0x0a]),
    };
    for (const [file, bytes] of Object.entries(contents)) fs.writeFileSync(path.join(runDir, file), bytes);

    const { artifacts } = collect(runDir, { registration: buildRunRegistrationV1({ ...registration, agent }) });
    const hashed = (file) => ({
      path: file, sha256: createHash('sha256').update(contents[file]).digest('hex'), reason: null,
    });
    assert.deepEqual(artifacts, { task: hashed('task.md'), report: hashed(report) });
  }));
}

test('keeps artifact names for missing and unreadable files', () => withTempTree('run-settlement-facts-', (runDir) => {
  fs.mkdirSync(path.join(runDir, 'report.md'));
  assert.deepEqual(collect(runDir).artifacts, {
    task: { path: 'task.md', sha256: null, reason: 'absent' },
    report: { path: 'report.md', sha256: null, reason: 'unreadable' },
  });
}));

for (const requestedModelSource of ['codex default', 'family-unresolved']) {
  test(`maps an unpinned ${requestedModelSource} profile and an unknown end cause`, () =>
    withTempTree('run-settlement-facts-', (runDir) => {
      const unpinned = buildRunRegistrationV1({ ...registration, requestedModel: null, requestedModelSource });
      const { model, endCause, endCauseReason } = collect(runDir, { registration: unpinned, endCause: null });
      assert.equal(model.requested, null);
      assert.equal(model.requestedSource, null);
      assert.equal(endCause, null);
      assert.equal(endCauseReason, 'not_proven');
    }));
}
