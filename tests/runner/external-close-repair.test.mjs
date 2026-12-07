/** Verifies that the OW-098 closer repairs frozen settlements and fences their recorded writers. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ATTEMPT_OWNER_FILE, attemptOwnerBytes } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { readSettlementClose, SETTLEMENT_CLOSE_FILE, settlementCloseBytes } from '../../src/home/lib/meta/run-settlement-close.mjs';
import {
  buildSettlementIntent, readSettlementIntent, SETTLEMENT_INTENT_FILE, settlementIntentBytes,
} from '../../src/home/lib/meta/run-settlement-intent.mjs';
import {
  END_CAUSE, parseSettlementBytes, SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE,
} from '../../src/home/lib/meta/run-settlement.mjs';
import { closeMarkedAttemptExternally } from '../../src/home/lib/runner/external-close.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { collectRunSettlementFacts } from '../../src/home/lib/runner/run-settlement-facts.mjs';
import { sealRunSettlement } from '../../src/home/lib/runner/run-settlement-seal.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const startedAt = '2026-12-05T19:35:00.000Z';
const finishedAt = '2026-12-05T19:35:01.000Z';
const writerPid = 456;
const processStartedAt = Date.parse(startedAt);
const ownerGeneration = 2;
const registration = {
  version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4h', agent: 'codex-build',
  registeredAt: startedAt, requestedModel: 'test-model', requestedModelSource: 'family',
  repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
};
const running = { state: 'running', settlement_generation: 1 };
const verdict = { status: 'FAIL', finished_at: finishedAt };
const statusPatch = { state: 'failed', status: 'FAIL', finished_at: finishedAt };
const frozenClose = {
  finishedAt, endCause: END_CAUSE.infrastructure_failure, endCauseReason: null, reply: 'FAIL — frozen reply',
  recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
};
const ownerGone = {
  kind: 'owner_gone', ownerRole: 'launcher', ownerPid: 123, ownerGeneration: 1, identity: 'dead',
};
const stopObserved = {
  kind: 'owner_stop_observed', requestId: 'da23cedd-6587-4a43-9957-a7fe233ddb09',
  ownerRole: 'worker', ownerPid: writerPid, ownerProcessStartedAt: processStartedAt, ownerGeneration, acceptedAt: startedAt,
  kill: { method: 'signal', status: 0, error: null },
  childExit: { code: null, signal: 'SIGTERM', observedAt: finishedAt },
};
const write = (dir, file, bytes) => fs.writeFileSync(path.join(dir, file), bytes, 'utf8');
const read = (dir, file) => fs.readFileSync(path.join(dir, file));
const snapshot = (dir) => Object.fromEntries(fs.readdirSync(dir).map((file) => [file, read(dir, file)]));

function withAttempt(work, role = 'worker') {
  return withTempTree('external-close-repair-', (root) => {
    const runDir = path.join(root, '2026-12-05_193500.rid1_external');
    fs.mkdirSync(runDir);
    publishRunId(runDir, runId);
    write(runDir, RUN_REGISTRATION_FILE, runRegistrationBytes(registration));
    write(runDir, 'status.json', JSON.stringify(running));
    write(runDir, ATTEMPT_OWNER_FILE, attemptOwnerBytes({
      version: 1, runId, generation: ownerGeneration, handoff: null, updatedAt: startedAt,
      owner: { role, pid: writerPid, processStartedAt },
    }));
    return work(runDir);
  });
}

function recordClose(runDir) {
  write(runDir, 'status.json', JSON.stringify({ ...running, ...statusPatch }));
  write(runDir, 'meta.json', JSON.stringify(verdict));
  write(runDir, SETTLEMENT_CLOSE_FILE, settlementCloseBytes({ version: 1, runId, ...frozenClose }));
}

function writerIdentity(t, identity, runDir) {
  const before = snapshot(runDir);
  const kill = t.mock.fn(() => {
    assert.deepEqual(snapshot(runDir), before);
    if (identity === 'dead') throw Object.assign(new Error('writer exited'), { code: 'ESRCH' });
  });
  const probe = t.mock.fn(() => ({
    alive: processStartedAt, foreign: processStartedAt + 60_000, unverified: null,
  })[identity]);
  return { kill, probe };
}

function assertWriterProbed({ kill, probe }, identity) {
  assert.deepEqual(kill.mock.calls.map(({ arguments: args }) => args), [[writerPid, 0]]);
  assert.deepEqual(probe.mock.calls.map(({ arguments: [pid] }) => pid), identity === 'dead' ? [] : [writerPid]);
}

function assertReceipt(runDir, endCause) {
  const receipt = read(runDir, SETTLEMENT_FILE);
  assert.deepEqual(receipt, read(runDir, SETTLEMENT_SEAL_FILE));
  assert.equal(parseSettlementBytes(receipt).endCause, endCause);
}

test('a seal without a receipt publishes its exact bytes without a writer probe', (t) =>
  withAttempt(async (runDir) => {
    recordClose(runDir);
    write(runDir, 'reply.txt', `${frozenClose.reply}\n`);
    sealRunSettlement(runDir, collectRunSettlementFacts(runDir, { registration, ...frozenClose }));
    const seal = Buffer.from(`  ${read(runDir, SETTLEMENT_SEAL_FILE).toString('utf8').trim()}\r\n`, 'utf8');
    write(runDir, SETTLEMENT_SEAL_FILE, seal);
    const before = snapshot(runDir);
    const identityOptions = writerIdentity(t, 'alive', runDir);
    assert.deepEqual(await closeMarkedAttemptExternally(runDir, { identityOptions }), { outcome: 'receipted' });
    assert.equal(identityOptions.kill.mock.callCount(), 0);
    assert.equal(identityOptions.probe.mock.callCount(), 0);
    assert.deepEqual(snapshot(runDir), { ...before, [SETTLEMENT_FILE]: seal });
  }));

for (const identity of ['dead', 'alive']) {
  test(`a close without a seal checks its ${identity} writer`, (t) => withAttempt(async (runDir) => {
    recordClose(runDir);
    const before = snapshot(runDir);
    const identityOptions = writerIdentity(t, identity, runDir);
    const result = await closeMarkedAttemptExternally(runDir, { identityOptions });
    assertWriterProbed(identityOptions, identity);
    if (identity === 'alive') {
      assert.deepEqual(result, { outcome: 'deferred', reason: 'writer-alive' });
      assert.deepEqual(snapshot(runDir), before);
    } else {
      assert.deepEqual(result, { outcome: 'settled' });
      assertReceipt(runDir, frozenClose.endCause);
      assert.deepEqual(read(runDir, 'reply.txt'), Buffer.from(`${frozenClose.reply}\n`, 'utf8'));
      for (const [file, bytes] of Object.entries(before)) assert.deepEqual(read(runDir, file), bytes, file);
    }
  }));
}

test('a verdict without close facts is refused without probing a writer or creating an intent', (t) =>
  withAttempt(async (runDir) => {
    write(runDir, 'meta.json', JSON.stringify(verdict));
    const before = snapshot(runDir);
    const identityOptions = writerIdentity(t, 'dead', runDir);
    assert.deepEqual(await closeMarkedAttemptExternally(runDir, { identityOptions }),
      { outcome: 'refused', reason: 'close-facts-missing' });
    assert.equal(identityOptions.kill.mock.callCount(), 0);
    assert.deepEqual(snapshot(runDir), before);
  }));

for (const [version, proof, close, writerRole] of [
  [1, ownerGone, frozenClose, 'closer'],
  [2, stopObserved, { ...frozenClose, endCause: null, endCauseReason: 'not_proven' }, 'worker'],
]) {
  const intent = buildSettlementIntent({ version, runId, ownerGeneration, proof, verdict, statusPatch, close });
  for (const identity of ['dead', 'foreign', 'alive', 'unverified']) {
    test(`a saved v${version} intent checks its ${identity} writer`, (t) => withAttempt(async (runDir) => {
      const intentBytes = settlementIntentBytes(intent);
      write(runDir, SETTLEMENT_INTENT_FILE, intentBytes);
      const before = snapshot(runDir);
      const identityOptions = writerIdentity(t, identity, runDir);
      const deliverReply = t.mock.fn();
      const result = await closeMarkedAttemptExternally(runDir, { identityOptions, deliverReply });
      assertWriterProbed(identityOptions, identity);
      assert.equal(deliverReply.mock.callCount(), 0);
      if (identity === 'alive' || identity === 'unverified') {
        assert.deepEqual(result, { outcome: 'deferred', reason: `writer-${identity}` });
        assert.deepEqual(snapshot(runDir), before);
      } else {
        assert.deepEqual(result, { outcome: 'settled', proof: proof.kind });
        assert.deepEqual(read(runDir, SETTLEMENT_INTENT_FILE), intentBytes);
        assert.deepEqual(read(runDir, ATTEMPT_OWNER_FILE), before[ATTEMPT_OWNER_FILE]);
        assert.equal(readSettlementClose(runDir).value.endCause, close.endCause);
        assertReceipt(runDir, close.endCause);
      }
    }, writerRole));
  }
}

test('a fresh close records abandoned with owner_gone proof and delivers the reply', (t) =>
  withAttempt(async (runDir) => {
    const identityOptions = writerIdentity(t, 'dead', runDir);
    const deliverReply = t.mock.fn();
    const result = await closeMarkedAttemptExternally(runDir, {
      agent: registration.agent, reason: 'Departed owner', action: 'fail-no-result', extraLines: [],
      now: () => new Date(finishedAt), identityOptions, deliverReply,
    });
    assertWriterProbed(identityOptions, 'dead');
    assert.equal(result.outcome, 'closed');
    const intent = readSettlementIntent(runDir).value;
    assert.equal(intent.version, 1);
    assert.deepEqual(intent.proof, {
      kind: 'owner_gone', ownerRole: 'worker', ownerPid: writerPid, ownerGeneration, identity: 'dead',
    });
    assert.equal(intent.close.endCause, END_CAUSE.abandoned);
    assert.equal(readSettlementClose(runDir).value.endCause, END_CAUSE.abandoned);
    assertReceipt(runDir, END_CAUSE.abandoned);
    assert.deepEqual(deliverReply.mock.calls.map(({ arguments: args }) => args), [[intent.close.reply]]);
  }));
