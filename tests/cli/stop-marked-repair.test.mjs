/** Verifies OW-098 7.4h repair discovery and output with a double for the gated closer. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { ATTEMPT_OWNER_FILE, attemptOwnerBytes } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_CLOSE_FILE, settlementCloseBytes } from '../../src/home/lib/meta/run-settlement-close.mjs';
import { SETTLEMENT_INTENT_FILE, settlementIntentBytes } from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { stopRequestFile } from '../../src/home/lib/meta/run-stop-request.mjs';
import { OPERATOR_STOP_REASON } from '../../src/home/lib/meta/verdict.mjs';
import { requireHeldAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { stopMarkedAttempt } from '../../src/home/lib/runner/marked-stop.mjs';
import { newRunId, publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { collectRunSettlementFacts } from '../../src/home/lib/runner/run-settlement-facts.mjs';
import { sealRunSettlement, settleRun } from '../../src/home/lib/runner/run-settlement-seal.mjs';
import { detectSettlementRepair } from '../../src/home/lib/runner/settlement-repair.mjs';
import { buildAcceptedStopIntent } from '../../src/home/lib/runner/worker-accepted-stop.mjs';
import { NO_RECOVERY } from '../../src/home/lib/runner/worker-terminal.mjs';
import { DEAD_PID } from '../meta/test-fixtures.mjs';
import { withTempTree } from '../temp-tree.mjs';

const startedAt = '2026-12-05T19:35:00.000Z';
const finishedAt = '2026-12-05T19:35:01.000Z';
const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const generation = 2;
const owner = { role: 'worker', pid: DEAD_PID, processStartedAt: Date.parse(startedAt) };
const registration = {
  version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4g7g', agent: 'codex-build',
  registeredAt: startedAt, requestedModel: 'test-model', requestedModelSource: 'family',
  repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
};
const running = { state: 'running', agent: registration.agent, settlement_generation: 1, started_at: startedAt };
const closeFacts = {
  finishedAt, endCause: 'completed', endCauseReason: null, reply: null,
  recoveryDecision: NO_RECOVERY,
};
const closeBytes = settlementCloseBytes({ version: 1, runId, ...closeFacts });
const okVerdict = { status: 'OK', finished_at: finishedAt };
const observedExit = 'Worker observed child exit; descendant termination unverified. Recorded FAIL verdict.';
const recordedClose = (dir) => `Stopped run ${dir}: its owner had already exited; completed the recorded close FAIL verdict.`;
const finishedSettlement = (dir) => `Run ${dir} had an unfinished close; completed its settlement (verdict OK).`;
const unresolved = (dir, reason) => `Run ${dir} could not be stopped (${reason}); nothing was changed.`;
const write = (dir, name, data) => fs.writeFileSync(path.join(dir, name), data, 'utf8');
const writeJson = (dir, name, value) => write(dir, name, JSON.stringify(value));

function withAttempt(work) {
  return withTempTree('stop-marked-repair-', (root) => {
    const runDir = path.join(root, 'project', '2026-12-05_193500.rid1_stop');
    fs.mkdirSync(runDir, { recursive: true });
    publishRunId(runDir, runId);
    write(runDir, RUN_REGISTRATION_FILE, runRegistrationBytes(registration));
    write(runDir, ATTEMPT_OWNER_FILE, attemptOwnerBytes({
      version: 1, runId, generation, owner, handoff: null, updatedAt: startedAt,
    }));
    writeJson(runDir, 'status.json', running);
    return work(runDir);
  });
}

function terminalStatus(dir, verdict = okVerdict) {
  writeJson(dir, 'status.json', { ...running, ...verdict, state: verdict.status === 'OK' ? 'finished' : 'failed' });
}

function writeIntent(dir, proof) {
  const verdict = { status: 'FAIL', reason: OPERATOR_STOP_REASON, finished_at: finishedAt };
  const intent = proof === 'owner_stop_observed' ? buildAcceptedStopIntent({
    credential: { runId, generation, ...owner },
    operatorStop: {
      requestId: newRunId(), acceptedAt: startedAt, kill: { method: 'signal', status: null, error: null },
      childExit: { code: null, signal: 'SIGKILL', observedAt: finishedAt },
    },
    stopFields: { tree_stop: { state: 'unverified' } },
    verdict: { meta: verdict, reply: 'FAIL — operator stop' },
    recoveryDecision: NO_RECOVERY,
  }) : {
    version: 1, runId, ownerGeneration: generation + 1,
    proof: { kind: 'owner_gone', identity: 'dead', ownerRole: owner.role, ownerPid: owner.pid, ownerGeneration: generation },
    verdict,
    statusPatch: { state: 'failed', status: 'FAIL', finished_at: finishedAt },
    close: { ...closeFacts, endCause: 'infrastructure_failure', reply: 'FAIL — recorded close' },
  };
  write(dir, SETTLEMENT_INTENT_FILE, settlementIntentBytes(intent));
  writeJson(dir, 'meta.json', verdict);
  terminalStatus(dir, verdict);
  return intent;
}

function seal(dir) {
  sealRunSettlement(dir, collectRunSettlementFacts(dir, { registration, ...closeFacts }));
}

function requestFiles(dir) {
  return fs.readdirSync(dir).filter((entry) => entry.startsWith('stop-request.'));
}

async function assertStop(t, dir, closer, expected, options) {
  const settleUnderGate = t.mock.fn((runDir, gate) => {
    assert.equal(runDir, dir);
    assert.equal(requireHeldAttemptGate(runDir, gate), runId);
    return closer();
  });
  assert.deepEqual(await stopMarkedAttempt(dir, {
    settleUnderGate, waitMs: 0, onRequested: () => assert.fail('stop must not publish a request'), ...options,
  }), expected);
  assert.equal(settleUnderGate.mock.callCount(), 1);
  assert.deepEqual(requestFiles(dir), []);
}

for (const [kind, arrange] of [
  ['seal-only', (dir) => { writeIntent(dir, 'owner_stop_observed'); seal(dir); }],
  ['intent', (dir) => { write(dir, SETTLEMENT_INTENT_FILE, '{}'); terminalStatus(dir); }],
  ['close', (dir) => { write(dir, SETTLEMENT_CLOSE_FILE, closeBytes); terminalStatus(dir); }],
  ['verdict-only', (dir) => { writeJson(dir, 'meta.json', okVerdict); terminalStatus(dir); }],
]) {
  test(`${kind} discovery sends the run to the closer before any shortcut`, (t) => withAttempt(async (dir) => {
    arrange(dir);
    assert.equal(detectSettlementRepair(dir).kind, kind);
    await assertStop(t, dir, () => {
      writeJson(dir, 'meta.json', okVerdict);
      return { outcome: 'settled' };
    }, { exitCode: 0, output: finishedSettlement(dir) });
  }));
}

for (const [kind, label, arrange, message] of [
  ['receipted', 'saved reply', (dir) => { writeIntent(dir, 'owner_stop_observed'); seal(dir); settleRun(dir); }, () => observedExit],
  ['receipted', 'verdict', (dir) => { writeJson(dir, 'meta.json', okVerdict); seal(dir); settleRun(dir); },
    (dir) => `Run ${dir} already has a verdict (OK); no changes made.`],
  ['none', 'terminal status', terminalStatus, (dir) => `Run ${dir} is not marked running (state: finished); no changes made.`],
]) {
  test(`${kind} discovery preserves the existing ${label} answer`, () =>
    withAttempt(async (dir) => {
      arrange(dir);
      assert.equal(detectSettlementRepair(dir).kind, kind);
      assert.deepEqual(await stopMarkedAttempt(dir, {
        settleUnderGate: () => assert.fail('existing answer must bypass the closer'),
      }), { exitCode: 0, output: message(dir) });
      assert.deepEqual(requestFiles(dir), []);
    }));
}

for (const outcome of ['settled', 'receipted', 'already_receipted']) {
  for (const [proof, message] of [[undefined, finishedSettlement], ['owner_stop_observed', () => observedExit],
    ['owner_gone', recordedClose]]) {
    test(`${outcome} renders ${proof ?? 'the final verdict'} without publishing a request`, (t) => withAttempt(async (dir) => {
      if (proof) writeIntent(dir, proof);
      else writeJson(dir, 'meta.json', okVerdict);
      await assertStop(t, dir, () => ({ outcome, ...(proof && { proof }) }), { exitCode: 0, output: message(dir) });
    }));
  }
}

test('a successful receipt with unavailable verdict metadata reports an unknown verdict', (t) => withAttempt(async (dir) => {
  seal(dir);
  await assertStop(t, dir, () => ({ outcome: 'receipted' }), {
    exitCode: 0, output: `Run ${dir} had an unfinished close; completed its settlement (verdict unknown).`,
  });
}));

test('a repair proof still describes the recorded event when the saved intent is unavailable', (t) => withAttempt(async (dir) => {
  writeJson(dir, 'meta.json', okVerdict);
  await assertStop(t, dir, () => ({ outcome: 'settled', proof: 'owner_gone' }), {
    exitCode: 0, output: recordedClose(dir),
  });
}));

test('a candidate renders a fresh close without publishing a request', (t) => withAttempt(async (dir) => {
  const intent = writeIntent(dir, 'owner_gone');
  await assertStop(t, dir, () => ({ outcome: 'closed', intent }), {
    exitCode: 0, output: `Stopped run ${dir}: its owner had already exited; recorded FAIL verdict.`,
  });
}));

const writerAlive = (dir) => `Run ${dir} is still being closed by its owner; nothing was changed. Try again shortly.`;
const writerUnverified = (dir) => `Run ${dir} has an unfinished close whose writer could not be verified; nothing was changed.`;
for (const [settlement, message] of [
  [{ outcome: 'deferred', reason: 'writer-alive' }, writerAlive],
  [{ outcome: 'deferred', reason: 'writer-unverified' }, writerUnverified],
  [{ outcome: 'refused', reason: 'close-facts-missing' }, (dir) =>
    `Run ${dir} has a verdict (OK) but no close facts; its settlement cannot be completed and nothing was changed.`],
  [{ outcome: 'refused', reason: 'reply-conflict' }, (dir) => unresolved(dir, 'reply-conflict')],
  [{ outcome: 'refused', reason: 'intent-prefix-conflict', stage: 'reply' }, (dir) =>
    unresolved(dir, 'intent-prefix-conflict at reply')],
  [{ outcome: 'unresolved', reason: 'owner-absent' }, (dir) => unresolved(dir, 'owner-absent')],
  ...['none', 'unsealed', 'owner-alive'].map((outcome) => [{ outcome }, (dir) => unresolved(dir, outcome)]),
]) {
  const { outcome, reason, stage } = settlement;
  test(`${[outcome, reason, stage].filter(Boolean).join(' ')} returns an error without publishing a request`, (t) =>
    withAttempt(async (dir) => {
      writeJson(dir, 'meta.json', okVerdict);
      await assertStop(t, dir, () => settlement, { exitCode: 1, output: message(dir) });
    }));
}

test('a candidate that disappears during gate acquisition still cannot publish a request', (t) => withAttempt(async (dir) => {
  const closePath = path.join(dir, SETTLEMENT_CLOSE_FILE);
  write(dir, SETTLEMENT_CLOSE_FILE, closeBytes);
  await assertStop(t, dir, () => ({ outcome: 'owner-alive' }), { exitCode: 1, output: unresolved(dir, 'owner-alive') }, {
    gateOptions: {
      createServer(...args) {
        if (fs.existsSync(closePath)) fs.renameSync(closePath, path.join(dir, 'previous-close'));
        return createServer(...args);
      },
    },
  });
}));

for (const reason of [undefined, 'writer-alive', 'writer-unverified']) {
  test(reason ? `polling keeps waiting after ${reason}` : 'the next poll discovers a new close while the owner is alive', (t) =>
    withAttempt(async (dir) => {
      const requestFile = stopRequestFile(generation);
      const requestPath = path.join(dir, requestFile);
      const closePath = path.join(dir, SETTLEMENT_CLOSE_FILE);
      const probe = t.mock.fn(() => owner.processStartedAt);
      const onRequested = t.mock.fn(() => fs.readFileSync(requestPath));
      let nextResult = reason ? { outcome: 'deferred', reason } : { outcome: 'settled' };
      const settleUnderGate = t.mock.fn((runDir, gate) => {
        assert.equal(requireHeldAttemptGate(runDir, gate), runId);
        if (!fs.existsSync(closePath)) return { outcome: 'owner-alive' };
        const observed = nextResult;
        nextResult = { outcome: 'settled' };
        return observed;
      });
      let time = 0;
      assert.deepEqual(await stopMarkedAttempt(dir, {
        settleUnderGate, onRequested, monotonicNow: () => time,
        waitForPoll(ms) {
          time += ms;
          assert.ok(time <= 2_000, 'stop missed the pending close');
          if (time !== 1_000) return;
          write(dir, SETTLEMENT_CLOSE_FILE, closeBytes);
          writeJson(dir, 'meta.json', okVerdict);
          terminalStatus(dir);
        },
        identityOptions: { kill: (pid, signal) => assert.deepEqual([pid, signal], [owner.pid, 0]), probe },
      }), { exitCode: 0, output: finishedSettlement(dir) });
      assert.equal(probe.mock.callCount(), 0, 'the waiting poll must ignore the live probe');
      assert.equal(settleUnderGate.mock.callCount(), reason ? 3 : 2);
      assert.equal(onRequested.mock.callCount(), 1);
      assert.deepEqual(requestFiles(dir), [requestFile]);
      assert.deepEqual(fs.readFileSync(requestPath), onRequested.mock.calls[0].result);
    }));
}
