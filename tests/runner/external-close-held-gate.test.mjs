/** OW-098 7.4g7b (D24) lets stop settle and replay without taking ownership of the caller's gate. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ATTEMPT_OWNER_FILE, attemptOwnerBytes } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_INTENT_FILE, settlementIntentBytes } from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { tryAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { issueAttemptHandoff } from '../../src/home/lib/runner/attempt-handoff.mjs';
import {
  closeMarkedAttemptExternally, settleMarkedAttemptUnderGate,
} from '../../src/home/lib/runner/external-close.mjs';
import { publishRunId, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const otherRunId = 'da23cedd-6587-4a43-9957-a7fe233ddb09';
const startedAt = '2026-12-05T19:35:00.000Z';
const finishedAt = '2026-12-05T19:35:01.000Z';
const launcher = { pid: 123, processStartedAt: Date.parse(startedAt) };
const options = {
  agent: 'codex-build', reason: 'Owner disappeared — inspect the run', action: 'fail-no-result',
  now: () => new Date(finishedAt),
  identityOptions: { kill() { throw Object.assign(new Error('no such process'), { code: 'ESRCH' }); } },
};

const write = (dir, name, data) => fs.writeFileSync(path.join(dir, name), data, 'utf8');
const snapshot = (dir) => Object.fromEntries(fs.readdirSync(dir, { withFileTypes: true })
  .map((entry) => [entry.name, entry.isDirectory() ? snapshot(path.join(dir, entry.name)) :
    fs.readFileSync(path.join(dir, entry.name))]));

function withAttempt(work) {
  return withTempTree('external-close-held-gate-', async (root) => {
    const runDir = path.join(root, 'project', '2026-12-05_193500.rid1_external');
    fs.mkdirSync(runDir, { recursive: true });
    publishRunId(runDir, runId);
    write(runDir, 'status.json', JSON.stringify({ state: 'running', pid: 987, settlement_generation: 1 }));
    write(runDir, RUN_REGISTRATION_FILE, runRegistrationBytes({
      version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4g6c1', agent: options.agent,
      registeredAt: startedAt, requestedModel: 'test-model', requestedModelSource: 'family',
      repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
    }));
    const attempt = { runDir, runId };
    const issued = await issueAttemptHandoff({ ...attempt, ...launcher, now: () => new Date(startedAt) });
    assert.equal(issued.issued, true);
    return work(attempt, root);
  });
}

async function withStopGate(attempt, work) {
  const gate = await tryAttemptGate({ ...attempt, role: 'stop' });
  assert.equal(gate.gated, true);
  try {
    return await work(gate);
  } finally {
    await gate.release();
  }
}

async function assertGateBusy(attempt) {
  const contender = await tryAttemptGate({ ...attempt, role: 'closer' });
  try {
    assert.deepEqual(contender, { gated: false, busy: true });
  } finally {
    await contender.release?.();
  }
}

test('a dead owner closes while the caller keeps the stop gate through delivery and return', (t) =>
  withAttempt(async (attempt) => {
    const { runDir } = attempt;
    await withStopGate(attempt, async (gate) => {
      const deliverReply = t.mock.fn(() => assertGateBusy(attempt));
      const alias = `${runDir}${path.sep}.${path.sep}`;
      const result = await settleMarkedAttemptUnderGate(alias, gate, { ...options, deliverReply });
      assert.equal(result.outcome, 'closed');
      assert.equal(Object.hasOwn(result, 'replayed'), false);
      assert.equal(result.intent.proof.identity, 'dead');
      assert.equal(result.delivery, undefined, 'the gate must stay busy during delivery');
      assert.equal(deliverReply.mock.callCount(), 1);
      await assertGateBusy(attempt);
    });
    await withStopGate(attempt, () => {});
  }));

for (const value of ['Owner disappeared — inspect the run', ' ']) {
  test(`held gate resolves and validates a ${value.trim() ? 'valid' : 'blank'} reason once after owner departure`, (t) =>
    withAttempt((attempt) => withStopGate(attempt, async (gate) => {
      const kill = t.mock.fn(options.identityOptions.kill);
      const reason = t.mock.fn(() => {
        // OW-144 D1 lets the supplier run only once, after departure and before terminal writes.
        assert.deepEqual(kill.mock.calls.map(({ arguments: args }) => args), [[launcher.pid, 0]]);
        assert.equal(fs.existsSync(path.join(attempt.runDir, SETTLEMENT_INTENT_FILE)), false);
        return value;
      });
      const settling = settleMarkedAttemptUnderGate(attempt.runDir, gate, { ...options, reason, identityOptions: { kill } });
      if (value.trim()) {
        const result = await settling;
        assert.equal(result.outcome, 'closed');
        assert.equal(result.intent.verdict.reason, value);
      } else {
        await assert.rejects(settling, { name: 'TypeError', message: 'External close requires a reason' });
        assert.equal(fs.existsSync(path.join(attempt.runDir, SETTLEMENT_INTENT_FILE)), false);
      }
      assert.equal(reason.mock.callCount(), 1);
    })));
}

test('a saved intent replays under the stop gate without replacing the recorded owner', (t) =>
  withAttempt((attempt) => withStopGate(attempt, async (gate) => {
    const { runDir } = attempt;
    const ownerBytes = attemptOwnerBytes({
      version: 1, runId, generation: 2, owner: { role: 'closer', ...launcher },
      handoff: null, updatedAt: finishedAt,
    });
    write(runDir, ATTEMPT_OWNER_FILE, ownerBytes);
    const intent = {
      version: 1, runId, ownerGeneration: 2,
      proof: { kind: 'owner_gone', ownerRole: 'launcher', ownerPid: launcher.pid, ownerGeneration: 1, identity: 'dead' },
      verdict: { status: 'FAIL', finished_at: finishedAt },
      statusPatch: { state: 'failed', status: 'FAIL', finished_at: finishedAt },
      close: {
        finishedAt, endCause: 'infrastructure_failure', endCauseReason: null,
        recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
        reply: 'FAIL — previous intent',
      },
    };
    const intentBytes = settlementIntentBytes(intent);
    write(runDir, SETTLEMENT_INTENT_FILE, intentBytes);
    const deliverReply = t.mock.fn();
    const kill = t.mock.fn(() => { throw Object.assign(new Error('departed'), { code: 'ESRCH' }); });
    const result = await settleMarkedAttemptUnderGate(runDir, gate, { deliverReply, identityOptions: { kill } });
    assert.deepEqual(result, { outcome: 'settled', proof: 'owner_gone' });
    assert.deepEqual(kill.mock.calls.map(({ arguments: args }) => args), [[launcher.pid, 0]]);
    assert.equal(deliverReply.mock.callCount(), 0);
    assert.deepEqual(fs.readFileSync(path.join(runDir, ATTEMPT_OWNER_FILE)), ownerBytes);
    assert.deepEqual(fs.readFileSync(path.join(runDir, SETTLEMENT_INTENT_FILE)), intentBytes);
    await assertGateBusy(attempt);
  })));

for (const [label, gateAttempt, asCandidate] of [
  ['a gate for another folder', (attempt, root) => {
    const runDir = path.join(root, 'other');
    fs.mkdirSync(runDir);
    publishRunId(runDir, attempt.runId);
    return { ...attempt, runDir };
  }, (gate) => gate],
  ['a gate for a different run ID', (attempt) => ({ ...attempt, runId: otherRunId }), (gate) => gate],
  ['an object marked as not gated', (attempt) => attempt, (gate) => ({ ...gate, gated: false })],
]) {
  test(`${label} is rejected before any file changes`, () =>
    withAttempt((attempt, root) => withStopGate(gateAttempt(attempt, root), async (gate) => {
      const { runDir } = attempt;
      const before = snapshot(runDir);
      const result = await settleMarkedAttemptUnderGate(runDir, asCandidate(gate), options);
      assert.deepEqual(result, { outcome: 'unresolved', reason: 'gate-mismatch' });
      assert.ok(Object.isFrozen(result));
      assert.deepEqual(snapshot(runDir), before);
    })));
}

test('the acquiring closer defers when stop holds the attempt gate', () =>
  withAttempt((attempt) => withStopGate(attempt, async () => {
    const { runDir } = attempt;
    const before = snapshot(runDir);
    const result = await closeMarkedAttemptExternally(runDir, options);
    assert.deepEqual(result, { outcome: 'deferred' });
    assert.ok(Object.isFrozen(result));
    assert.deepEqual(snapshot(runDir), before);
  })));

test('the acquiring closer still reports an unavailable run ID after taking the gate', (t) =>
  withAttempt(async (attempt) => {
    const { runDir } = attempt;
    const before = snapshot(runDir);
    const readFile = fs.readFileSync;
    let idReads = 0;
    const readError = t.mock.method(fs, 'readFileSync', (file, ...args) => {
      if (file === path.join(runDir, RUN_ID_FILE) && ++idReads === 2) {
        throw Object.assign(new Error('run ID unavailable'), { code: 'ENOENT' });
      }
      return readFile(file, ...args);
    });
    const result = await closeMarkedAttemptExternally(runDir, options);
    readError.mock.restore();
    assert.deepEqual(result, { outcome: 'unresolved', reason: 'run-id-unavailable' });
    assert.deepEqual(snapshot(runDir), before);
    await withStopGate(attempt, () => {});
  }));
