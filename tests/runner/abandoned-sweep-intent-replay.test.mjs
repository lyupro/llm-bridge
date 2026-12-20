/** Guards OW-098 D22 and D24 replay after an intent has already made status terminal. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readJson } from '../../src/home/lib/meta/paths.mjs';
import { ATTEMPT_OWNER_FILE, attemptOwnerBytes } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_CLOSE_FILE } from '../../src/home/lib/meta/run-settlement-close.mjs';
import { buildSettlementIntentV1, SETTLEMENT_INTENT_FILE } from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { sweepAbandonedRuns } from '../../src/home/lib/runner/abandoned-sweep.mjs';
import { tryAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { applySettlementIntent } from '../../src/home/lib/runner/settlement-intent-apply.mjs';
import { publishSettlementIntent } from '../../src/home/lib/runner/settlement-intent.mjs';
import { buildAcceptedStopIntent } from '../../src/home/lib/runner/worker-accepted-stop.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const startedAt = '2026-12-05T19:35:00.000Z';
const finishedAt = '2026-12-05T19:35:01.000Z';
const agent = 'codex-build';
const recoveryDecision = { disposition: 'not_applicable', childRunId: null, reason: null };
const terminalFiles = [SETTLEMENT_CLOSE_FILE, 'reply.txt', SETTLEMENT_SEAL_FILE, SETTLEMENT_FILE];
const read = (dir, name) => fs.readFileSync(path.join(dir, name));
const write = (dir, name, value) => fs.writeFileSync(path.join(dir, name), value, 'utf8');
const snapshot = (dir) => Object.fromEntries(fs.readdirSync(dir).map((name) => [name, read(dir, name)]));

// Use the abandonment suite's marked run shape and the worker suite's accepted-stop observation.
function markedRun(root, variant, state = 'running') {
  const runsRoot = path.join(root, variant, 'project');
  const run = '2026-12-05_193500.rid1_parent';
  const runDir = path.join(runsRoot, run);
  fs.mkdirSync(runDir, { recursive: true });
  write(runDir, 'status.json', JSON.stringify({
    state, pid: 999999999, agent, repo: root, retention: { bytes_freed: 123 }, settlement_generation: 1,
  }));
  write(runDir, 'state-before.txt', '');
  publishRunId(runDir, runId);
  write(runDir, RUN_REGISTRATION_FILE, runRegistrationBytes({
    version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4g7f6', agent,
    registeredAt: startedAt, requestedModel: 'test-model', requestedModelSource: 'family',
    repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
  }));
  write(runDir, 'task.md', 'fixture task\n');
  write(runDir, 'report.md', 'parent report\n');
  return { runsRoot, repoRoot: root, run, runDir, runId };
}

const operatorStop = {
  requestId: 'da23cedd-6587-4a43-9957-a7fe233ddb09', acceptedAt: startedAt,
  kill: { method: 'taskkill', status: 0, error: null },
  childExit: { code: null, signal: 'SIGTERM', observedAt: '2026-12-05T19:35:00.017Z' },
};
const stopReason = 'run stopped by an operator request';
const v2 = buildAcceptedStopIntent({
  credential: { runId, generation: 2, role: 'worker', pid: 123, processStartedAt: Date.parse(startedAt) },
  operatorStop,
  stopFields: {
    stopped_on_deadline: false, elapsed_ms: 17, stdio_drained: true,
    stop: { trigger: 'operator-request', stopped_at: startedAt, tree_stop: { state: 'unverified' } },
  },
  verdict: { meta: { agent, status: 'FAIL', finished_at: finishedAt, reason: stopReason }, reply: `FAIL — ${stopReason}` },
  recoveryDecision,
});
const v1 = buildSettlementIntentV1({
  version: 1, runId, ownerGeneration: 3,
  proof: { kind: 'owner_gone', ownerRole: 'worker', ownerPid: 123, ownerGeneration: 2, identity: 'dead' },
  verdict: { agent, status: 'FAIL', finished_at: finishedAt, reason: 'frozen abandonment reason' },
  statusPatch: { state: 'failed', status: 'FAIL', finished_at: finishedAt },
  close: {
    finishedAt, endCause: 'infrastructure_failure', endCauseReason: null, recoveryDecision,
    reply: 'FAIL — frozen abandonment reply',
  },
});

async function apply(t, { runDir }, intent, interruption) {
  const role = intent.version === 2 ? 'worker' : 'closer';
  write(runDir, ATTEMPT_OWNER_FILE, attemptOwnerBytes({
    version: 1, runId, generation: intent.ownerGeneration, updatedAt: startedAt, handoff: null,
    owner: { role, pid: 123, processStartedAt: Date.parse(startedAt) },
  }));
  const gate = await tryAttemptGate({ runDir, runId, role });
  assert.equal(gate.gated, true);
  try {
    assert.deepEqual(publishSettlementIntent(runDir, gate, intent), { outcome: 'published' });
    if (!interruption) {
      assert.equal(applySettlementIntent(runDir, gate, intent).settlement, 'published');
      return;
    }

    // Fail the next publication so the real apply path leaves precisely the earlier stages on disk.
    const [stage, file] = interruption;
    const linkSync = fs.linkSync;
    const link = t.mock.method(fs, 'linkSync', (source, target) => {
      if (target === path.join(runDir, file)) throw new Error('injected interruption');
      return linkSync(source, target);
    });
    try {
      assert.throws(() => applySettlementIntent(runDir, gate, intent), { stage, message: 'injected interruption' });
    } finally {
      link.mock.restore();
    }
    assert.deepEqual(readJson(path.join(runDir, 'meta.json')), intent.verdict);
    const status = readJson(path.join(runDir, 'status.json'));
    for (const [key, value] of Object.entries(intent.statusPatch)) assert.deepEqual(status[key], value, key);
    const cutoff = terminalFiles.indexOf(file);
    for (const [index, artifact] of terminalFiles.entries()) {
      assert.equal(fs.existsSync(path.join(runDir, artifact)), index < cutoff, artifact);
    }
  } finally {
    await gate.release();
  }
}

async function sweep(t, { runsRoot, repoRoot }, gateOptions, writerProbes = []) {
  const kill = t.mock.fn(() => { throw Object.assign(new Error('writer departed'), { code: 'ESRCH' }); });
  const probe = t.mock.fn(() => assert.fail('must not inspect the owner identity'));
  const now = t.mock.fn(() => assert.fail('must not generate a new settlement timestamp'));
  // OW-144 D1 keeps recovery capture out of replay even when a baseline exists.
  const supplier = t.mock.fn(() => '');
  const result = await sweepAbandonedRuns(runsRoot, supplier, { repoRoot, gateOptions, identityOptions: { kill, probe }, now });
  assert.deepEqual(kill.mock.calls.map(({ arguments: args }) => args), writerProbes);
  for (const forbidden of [probe, now, supplier]) assert.equal(forbidden.mock.callCount(), 0);
  return result;
}

async function sweepWithoutGate(t, attempt) {
  const createServer = t.mock.fn(() => assert.fail('must not attempt the gate'));
  const result = await sweep(t, attempt, { createServer });
  assert.equal(createServer.mock.callCount(), 0);
  return result;
}

for (const [intent, after, interruption] of [
  [v2, 'status', ['close', SETTLEMENT_CLOSE_FILE]],
  [v2, 'close', ['reply', 'reply.txt']],
  [v2, 'reply', ['seal', SETTLEMENT_SEAL_FILE]],
  [v1, 'status', ['close', SETTLEMENT_CLOSE_FILE]],
]) {
  test(`replays v${intent.version} interrupted after ${after} with uninterrupted settlement bytes`, (t) =>
    withTempTree('abandoned-sweep-intent-', async (root) => {
      const clean = markedRun(root, 'clean');
      const interrupted = markedRun(root, 'interrupted');
      await apply(t, clean, intent);
      await apply(t, interrupted, intent, interruption);

      assert.deepEqual(await sweep(t, interrupted, undefined, [[123, 0]]), {
        changed: [{ run: interrupted.run, state: intent.statusPatch.state, settlement: 'settled', proof: intent.proof.kind }],
        unresolved: [],
      });
      assert.deepEqual(snapshot(interrupted.runDir), snapshot(clean.runDir));
    }));
}

for (const [label, interruption] of [['and published', undefined], ['without a receipt', ['seal', SETTLEMENT_FILE]]]) {
  test(`a run sealed ${label} preserves existing bytes and fills only a missing receipt`, (t) =>
    withTempTree('abandoned-sweep-sealed-', async (root) => {
      const attempt = markedRun(root, 'sealed');
      await apply(t, attempt, v2, interruption);
      const before = snapshot(attempt.runDir);
      if (interruption) {
        assert.deepEqual(await sweep(t, attempt), {
          changed: [{ run: attempt.run, state: 'failed', settlement: 'receipted' }], unresolved: [],
        });
        assert.deepEqual(snapshot(attempt.runDir), { ...before, [SETTLEMENT_FILE]: before[SETTLEMENT_SEAL_FILE] });
      } else {
        assert.deepEqual(await sweepWithoutGate(t, attempt), { changed: [], unresolved: [] });
        assert.deepEqual(snapshot(attempt.runDir), before);
      }
    }));
}

test('a terminal marked run without an intent is untouched', (t) =>
  withTempTree('abandoned-sweep-no-intent-', async (root) => {
    const attempt = markedRun(root, 'done', 'finished');
    const before = snapshot(attempt.runDir);
    assert.deepEqual(await sweepWithoutGate(t, attempt), { changed: [], unresolved: [] });
    assert.deepEqual(snapshot(attempt.runDir), before);
  }));

for (const [file, code, reason] of [
  [SETTLEMENT_INTENT_FILE, 'EACCES', 'intent-invalid'],
  [SETTLEMENT_INTENT_FILE, 'ENOENT', 'intent-invalid'],
  [SETTLEMENT_SEAL_FILE, 'EACCES', 'seal-invalid'],
  [SETTLEMENT_SEAL_FILE, null, 'seal-invalid'],
]) {
  test(`repair refuses a terminal run with ${file} returning ${code ?? 'invalid bytes'}`, (t) =>
    withTempTree('abandoned-sweep-unreadable-', async (root) => {
      const attempt = markedRun(root, 'unreadable');
      await apply(t, attempt, v2, ['close', SETTLEMENT_CLOSE_FILE]);
      if (file === SETTLEMENT_SEAL_FILE) write(attempt.runDir, file, '{}\n');
      const before = snapshot(attempt.runDir);
      const readFileSync = fs.readFileSync;
      const reader = t.mock.method(fs, 'readFileSync', (name, ...args) => {
        if (code && name === path.join(attempt.runDir, file)) throw Object.assign(new Error(code), { code });
        return readFileSync(name, ...args);
      });
      try {
        assert.deepEqual(await sweep(t, attempt), {
          changed: [], unresolved: [{ run: attempt.run, outcome: 'refused', reason }],
        });
      } finally {
        reader.mock.restore();
      }
      assert.deepEqual(snapshot(attempt.runDir), before);
    }));
}

test('a busy gate defers replay and the next sweep finishes the run', (t) =>
  withTempTree('abandoned-sweep-busy-intent-', async (root) => {
    const attempt = markedRun(root, 'busy');
    await apply(t, attempt, v2, ['close', SETTLEMENT_CLOSE_FILE]);
    const gate = await tryAttemptGate({ runDir: attempt.runDir, runId, role: 'worker' });
    assert.equal(gate.gated, true);
    try {
      const before = snapshot(attempt.runDir);
      assert.deepEqual(await sweep(t, attempt), {
        changed: [], unresolved: [{ run: attempt.run, outcome: 'deferred', reason: undefined }],
      });
      assert.deepEqual(snapshot(attempt.runDir), before);
    } finally {
      await gate.release();
    }

    const clean = markedRun(root, 'clean');
    await apply(t, clean, v2);
    assert.deepEqual(await sweep(t, attempt, undefined, [[123, 0]]), {
      changed: [{ run: attempt.run, state: 'failed', settlement: 'settled', proof: v2.proof.kind }], unresolved: [],
    });
    assert.deepEqual(snapshot(attempt.runDir), snapshot(clean.runDir));
  }));
