/** Verifies that OW-098 7.4i retention preserves every transport file of a protected attempt. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { SETTLEMENT_GENERATION_STATUS_KEY } from '../src/home/lib/meta/run-registration-reader.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../src/home/lib/meta/run-registration-record.mjs';
import {
  buildSettlementV1, SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE, settlementBytes,
} from '../src/home/lib/meta/run-settlement.mjs';
import { cleanupRetention, TRANSPORT_FILES } from '../src/home/lib/retention.mjs';
import { publishRunId } from '../src/home/lib/runner/run-id.mjs';
import { DEAD_PID, makeChainRoot } from './meta/test-fixtures.mjs';

const NOW = Date.parse('2026-12-07T12:00:00.000Z');
const config = { enabled: true, days: 30 };
const registration = {
  version: 1, runId: '12345678-9abc-4def-8abc-123456789abc', settlementGeneration: 1,
  orderId: 'OW-098', phase: '7.4e5', agent: 'codex-build', registeredAt: '2026-11-01T09:00:00.000Z',
  requestedModel: 'test-model', requestedModelSource: 'family',
  repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
};

function markAttempt(runDir) {
  publishRunId(runDir, registration.runId);
  fs.writeFileSync(path.join(runDir, RUN_REGISTRATION_FILE), runRegistrationBytes(registration));
  fs.writeFileSync(path.join(runDir, 'status.json'), JSON.stringify({
    state: 'finished', status: 'OK', pid: DEAD_PID, [SETTLEMENT_GENERATION_STATUS_KEY]: 1,
  }), 'utf8');
}

function writeTransport(runDir) {
  for (const file of TRANSPORT_FILES) fs.writeFileSync(path.join(runDir, file), file, 'utf8');
}

test('retention keeps every transport file of an old, dead marked attempt without a receipt', () => {
  const name = '2026-11-01_090000.rid1_protected';
  const root = makeChainRoot([{ name, meta: { status: 'OK' } }]);
  const runDir = path.join(root, name);
  markAttempt(runDir);
  writeTransport(runDir);

  assert.equal(cleanupRetention(root, config, { now: NOW }), null);
  for (const file of TRANSPORT_FILES) {
    assert.equal(fs.readFileSync(path.join(runDir, file), 'utf8'), file);
  }
});

test('retention removes transport from old settled and legacy runs and accounts for both', () => {
  const names = ['2026-11-01_090000.rid1_settled', '2026-11-01_100000_legacy'];
  const root = makeChainRoot(names.map((name) => ({ name, meta: { status: 'OK' } })));
  const dirs = names.map((name) => path.join(root, name));
  const [settled] = dirs;
  markAttempt(settled);
  const { runId, orderId, phase, agent, repositoryIdentity, registeredAt, requestedModel, requestedModelSource } = registration;
  const facts = {
    version: 1, runId, orderId, phase, agent, repositoryIdentity, registeredAt,
    finishedAt: '2026-11-01T09:15:00.000Z',
    lifecycle: 'terminal', outcome: 'OK', outcomeReason: null, endCause: 'completed', endCauseReason: null,
    recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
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
  };
  const bytes = settlementBytes(buildSettlementV1(facts));
  fs.writeFileSync(path.join(settled, SETTLEMENT_FILE), bytes);
  fs.writeFileSync(path.join(settled, SETTLEMENT_SEAL_FILE), bytes);
  const remaining = dirs.map((dir) => fs.readdirSync(dir).sort());
  for (const dir of dirs) writeTransport(dir);

  const bytesPerRun = TRANSPORT_FILES.reduce((total, file) => total + Buffer.byteLength(file), 0);
  assert.deepEqual(cleanupRetention(root, config, { now: NOW }), {
    bytes_freed: 2 * bytesPerRun, runs: 2, days: config.days,
  });
  assert.deepEqual(dirs.map((dir) => fs.readdirSync(dir).sort()), remaining);
});

test('retention checks protection only after a folder passes liveness and age checks', () => {
  const names = ['2026-11-01_090000.rid1_dead', '2026-11-01_090000.rid1_live', '2026-12-07_110000.rid1_young'];
  const root = makeChainRoot(names.map((name) => ({ name })));
  const [dead, live, young] = names.map((name) => path.join(root, name));
  for (const [dir, pid] of [[dead, DEAD_PID], [live, process.pid]]) {
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({
      state: 'running', pid, agent: 'codex-build', slug: path.basename(dir), repo: root,
    }), 'utf8');
  }
  for (const dir of [dead, live, young]) writeTransport(dir);
  const consulted = [];

  const result = cleanupRetention(root, config, {
    now: NOW,
    protection(runDir) {
      consulted.push(runDir);
      return { protected: true, reason: 'unreceipted' };
    },
  });

  assert.deepEqual(consulted, [dead]);
  assert.equal(result, null);
});
