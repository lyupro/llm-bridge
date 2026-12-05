/** Guards OW-098 D22's owner checks and process-local lifetime for the terminal gate. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { kernelLockStrategy } from '../../src/home/lib/kernel-lock.mjs';
import { ATTEMPT_OWNER_FILE, attemptOwnerBytes } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_CLOSE_FILE, settlementCloseBytes } from '../../src/home/lib/meta/run-settlement-close.mjs';
import { SETTLEMENT_INTENT_FILE, settlementIntentBytes } from '../../src/home/lib/meta/run-settlement-intent.mjs';
import {
  acquireTerminalAuthority, liveTerminalAuthority, TERMINAL_AUTHORITY_REASONS,
} from '../../src/home/lib/runner/attempt-authority.mjs';
import { acquireAttemptGate, requireHeldAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { acceptAttemptHandoff, issueAttemptHandoff } from '../../src/home/lib/runner/attempt-handoff.mjs';
import { replaceAttemptOwner } from '../../src/home/lib/runner/attempt-owner.mjs';
import { publishRunId, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const otherRunId = 'da23cedd-6587-4a43-9957-a7fe233ddb09';
const at = '2026-12-05T19:35:00.000Z';
const kernelTests = { skip: kernelLockStrategy() === null ? 'no kernel lock strategy on this platform' : false };
const timing = { waitMs: 40, retryMs: 10, answerTimeoutMs: 200 };
const workerCredential = Object.freeze({
  runId, generation: 2, role: 'worker', pid: process.pid,
  processStartedAt: performance.timeOrigin, handoffToken: null,
});
const close = {
  finishedAt: at, endCause: 'abandoned', endCauseReason: null,
  recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
  reply: 'FAIL - owner gone',
};

function withAttempt(work) {
  return withTempTree('attempt-authority-', (root) => {
    const runDir = path.join(root, 'project', '2026-12-05_193500.rid1_slug');
    fs.mkdirSync(runDir, { recursive: true });
    publishRunId(runDir, runId);
    fs.writeFileSync(path.join(runDir, 'status.json'), '{"state":"running","settlement_generation":1}\n', 'utf8');
    fs.writeFileSync(path.join(runDir, RUN_REGISTRATION_FILE), runRegistrationBytes({
      version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4g5a',
      agent: 'codex-scout', registeredAt: at, requestedModel: 'test-model', requestedModelSource: 'family',
      repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
    }));
    return work({ runDir, runId });
  });
}

function withOwner(work, role = 'worker') {
  return withAttempt(async (attempt) => {
    const issued = await issueAttemptHandoff({ ...attempt, gateOptions: { timing } });
    assert.equal(issued.issued, true);
    if (role === 'launcher') return work(attempt, issued.credential);
    const accepted = await acceptAttemptHandoff({ ...attempt, token: issued.token, gateOptions: { timing } });
    assert.equal(accepted.accepted, true);
    return work(attempt, accepted.credential);
  });
}

function snapshot(runDir) {
  return fs.readdirSync(runDir).sort().map((name) => [name, fs.readFileSync(path.join(runDir, name))]);
}

async function assertGateFree(attempt) {
  const gate = await acquireAttemptGate({ ...attempt, role: 'closer', timing });
  assert.equal(gate.gated, true);
  await gate.release();
}

async function assertDenial(attempt, credential, reason, gateOptions = { timing }) {
  const { runDir } = attempt;
  const before = snapshot(runDir);
  const result = await acquireTerminalAuthority({ runDir, credential, gateOptions });
  try {
    assert.deepEqual(result, { authorized: false, reason });
    assert.equal(liveTerminalAuthority(runDir), null);
    assert.deepEqual(snapshot(runDir), before);
  } finally {
    await result.release?.();
  }
}

test('terminal authority exposes stable, frozen refusal codes', () => {
  assert.deepEqual(Object.values(TERMINAL_AUTHORITY_REASONS).sort(), [
    'already-held', 'authority-error', 'close-present', 'evidence-unreadable', 'gate-timeout', 'gate-unsupported',
    'handoff-mismatch', 'intent-present', 'owner-mismatch', 'owner-missing', 'run-id-mismatch',
  ]);
  assert.ok(Object.isFrozen(TERMINAL_AUTHORITY_REASONS));
});

test('a worker holds the actual gate until its idempotent release', kernelTests, () =>
  withOwner(async (attempt, credential) => {
    const { runDir } = attempt;
    const before = snapshot(runDir);
    const authority = await acquireTerminalAuthority({ runDir, credential, gateOptions: { timing } });
    let waiter;
    try {
      assert.equal(authority.authorized, true);
      assert.equal(authority.credential, credential);
      assert.equal(requireHeldAttemptGate(runDir, authority.gate), runId);
      assert.equal(liveTerminalAuthority(runDir), authority);
      waiter = await acquireAttemptGate({ ...attempt, role: 'closer', timing });
      assert.equal(waiter.busy, true);
      assert.equal(waiter.holder.role, 'worker');
    } finally {
      await waiter?.release?.();
      await authority.release?.();
    }
    assert.equal(liveTerminalAuthority(runDir), null);
    await authority.release();
    await assertGateFree(attempt);
    assert.deepEqual(snapshot(runDir), before);
  }));

test('a launcher with the pending token has terminal authority', kernelTests, () =>
  withOwner(async ({ runDir }, credential) => {
    const authority = await acquireTerminalAuthority({ runDir, credential, gateOptions: { timing } });
    try {
      assert.equal(authority.authorized, true);
      assert.equal(authority.credential, credential);
      assert.equal(requireHeldAttemptGate(runDir, authority.gate), runId);
    } finally {
      await authority.release?.();
    }
  }, 'launcher'));

for (const [label, change, reason] of [
  ['stale generation', (c) => ({ generation: c.generation - 1 }), 'owner-mismatch'],
  ['wrong PID', (c) => ({ pid: c.pid + 1 }), 'owner-mismatch'],
  ['wrong start time', (c) => ({ processStartedAt: c.processStartedAt + 0.25 }), 'owner-mismatch'],
  ['wrong role', () => ({ role: 'launcher' }), 'owner-mismatch'],
  ['wrong run ID', () => ({ runId: otherRunId }), 'run-id-mismatch'],
]) {
  test(`authority refuses a ${label} and releases the gate`, kernelTests, () =>
    withOwner(async (attempt, credential) => {
      const candidate = { ...credential, ...change(credential) };
      await assertDenial(attempt, candidate, reason);
      await assertGateFree({ ...attempt, runId: candidate.runId });
    }));
}

test('a pending handoff fences a worker and a launcher with a different token', kernelTests, () =>
  withOwner(async (attempt, credential) => {
    await assertDenial(attempt, { ...credential, role: 'worker', handoffToken: null }, 'owner-mismatch');
    await assertGateFree(attempt);
    await assertDenial(attempt, { ...credential, handoffToken: otherRunId }, 'handoff-mismatch');
    await assertGateFree(attempt);
  }, 'launcher'));

test('a missing owner record refuses and releases the gate', kernelTests, () =>
  withAttempt(async (attempt) => {
    await assertDenial(attempt, workerCredential, 'owner-missing');
    await assertGateFree(attempt);
  }));

for (const [label, file, bytes, reason] of [
  ['invalid owner', ATTEMPT_OWNER_FILE, '{', 'evidence-unreadable'],
  ['invalid recorded run ID', RUN_ID_FILE, '{', 'evidence-unreadable'],
  ['invalid intent', SETTLEMENT_INTENT_FILE, '{', 'evidence-unreadable'],
  ['invalid close', SETTLEMENT_CLOSE_FILE, '{', 'evidence-unreadable'],
  ['foreign owner', ATTEMPT_OWNER_FILE, attemptOwnerBytes({
    version: 1, runId: otherRunId, generation: 2, updatedAt: at,
    owner: { role: 'worker', pid: process.pid, processStartedAt: performance.timeOrigin }, handoff: null,
  }), 'owner-mismatch'],
  ['settlement intent', SETTLEMENT_INTENT_FILE, settlementIntentBytes({
    version: 1, runId, ownerGeneration: 3,
    proof: { kind: 'owner_gone', ownerRole: 'worker', ownerPid: process.pid, ownerGeneration: 2, identity: 'dead' },
    verdict: { status: 'FAIL', finished_at: at, reason: 'owner gone' },
    statusPatch: { state: 'abandoned', status: 'FAIL', finished_at: at }, close,
  }), 'intent-present'],
  ['settlement close', SETTLEMENT_CLOSE_FILE, settlementCloseBytes({ version: 1, runId, ...close }), 'close-present'],
]) {
  test(`authority refuses with ${label} evidence and releases the gate`, kernelTests, () =>
    withOwner(async (attempt, credential) => {
      fs.writeFileSync(path.join(attempt.runDir, file), bytes, 'utf8');
      await assertDenial(attempt, credential, reason);
      await assertGateFree(attempt);
    }));
}

test('another gate holder causes a timeout without writing', kernelTests, () =>
  withOwner(async (attempt, credential) => {
    const gate = await acquireAttemptGate({ ...attempt, role: 'closer', timing });
    assert.equal(gate.gated, true);
    try {
      await assertDenial(attempt, credential, 'gate-timeout');
    } finally {
      await gate.release();
    }
    await assertGateFree(attempt);
  }));

test('authority checks the owner after a competing holder changes it', kernelTests, () =>
  withOwner(async (attempt, credential) => {
    const { runDir } = attempt;
    const gate = await acquireAttemptGate({ ...attempt, role: 'closer', timing });
    assert.equal(gate.gated, true);
    const acquiring = acquireTerminalAuthority({
      runDir, credential, gateOptions: { timing: { ...timing, waitMs: 1_000 } },
    });
    try {
      replaceAttemptOwner(runDir, gate, {
        owner: { role: 'closer', pid: process.pid, processStartedAt: performance.timeOrigin },
        handoff: null, updatedAt: at,
      });
      const before = snapshot(runDir);
      await gate.release();
      assert.deepEqual(await acquiring, { authorized: false, reason: 'owner-mismatch' });
      assert.deepEqual(snapshot(runDir), before);
    } finally {
      await gate.release();
      await (await acquiring).release?.();
    }
    assert.equal(liveTerminalAuthority(runDir), null);
    await assertGateFree(attempt);
  }));

test('an unsupported gate backend refuses without opening a socket or writing', () =>
  withAttempt(async (attempt) => {
    await assertDenial(attempt, workerCredential, 'gate-unsupported', {
      platform: 'darwin', createServer: () => { assert.fail('an unsupported gate opened a socket'); },
    });
    if (kernelLockStrategy() !== null) await assertGateFree(attempt);
  }));

test('an unexpected gate acquisition error clears the local reservation', kernelTests, () =>
  withOwner(async (attempt, credential) => {
    await assertDenial(attempt, credential, 'authority-error', {
      timing, createServer: () => { throw new Error('injected gate failure'); },
    });
    const authority = await acquireTerminalAuthority({ runDir: attempt.runDir, credential });
    try {
      assert.equal(authority.authorized, true);
    } finally {
      await authority.release?.();
    }
  }));

test('same-process calls refuse immediately during acquisition, holding and release', kernelTests, () =>
  withOwner(async ({ runDir }, credential) => {
    const acquire = (dir) => acquireTerminalAuthority({
      runDir: dir, credential, gateOptions: { timing: { ...timing, waitMs: 3_000 } },
    });
    const alias = `${runDir}${path.sep}.`;
    const before = snapshot(runDir);
    async function assertAlreadyHeld() {
      const started = performance.now();
      const result = await acquire(alias);
      try {
        assert.deepEqual(result, { authorized: false, reason: 'already-held' });
        assert.ok(performance.now() - started < 750, 'same-process refusal must not wait on the gate');
      } finally {
        await result.release?.();
      }
    }

    const acquiring = acquire(runDir);
    try {
      assert.equal(liveTerminalAuthority(alias), null);
      await assertAlreadyHeld();
      const authority = await acquiring;
      assert.equal(authority.authorized, true);
      assert.equal(liveTerminalAuthority(alias), authority);
      await assertAlreadyHeld();
      const releasing = authority.release();
      assert.equal(liveTerminalAuthority(alias), null);
      await assertAlreadyHeld();
      await releasing;
      assert.deepEqual(snapshot(runDir), before);

      const next = await acquire(alias);
      try {
        assert.equal(next.authorized, true);
        await authority.release();
        assert.equal(liveTerminalAuthority(runDir), next);
      } finally {
        await next.release?.();
      }
    } finally {
      await (await acquiring).release?.();
    }
  }));

test('malformed credentials throw TypeError before attempting a gate', () =>
  withAttempt(async ({ runDir }) => {
    const before = snapshot(runDir);
    for (const credential of [undefined, null, [], {}, ...[
      { runId: 'legacy-id' }, { generation: 0 }, { generation: 1.5 }, { role: 'closer' }, { pid: 0 },
      { processStartedAt: Infinity }, { handoffToken: undefined }, { handoffToken: otherRunId },
      { role: 'launcher', handoffToken: 'invalid' },
    ].map((change) => ({ ...workerCredential, ...change }))]) {
      await assert.rejects(acquireTerminalAuthority({ runDir, credential }), TypeError);
      assert.equal(liveTerminalAuthority(runDir), null);
    }
    assert.deepEqual(snapshot(runDir), before);
  }));
