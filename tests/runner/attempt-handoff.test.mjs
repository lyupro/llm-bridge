import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { kernelLockStrategy } from '../../src/home/lib/kernel-lock.mjs';
import {
  ATTEMPT_OWNER_FILE, attemptOwnerBytes, readAttemptOwner,
} from '../../src/home/lib/meta/run-attempt-owner.mjs';
import {
  SETTLEMENT_CLOSE_FILE, readSettlementClose, settlementCloseBytes,
} from '../../src/home/lib/meta/run-settlement-close.mjs';
import {
  SETTLEMENT_INTENT_FILE, readSettlementIntent, settlementIntentBytes,
} from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { acquireAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import {
  ATTEMPT_HANDOFF_REASONS, acceptAttemptHandoff, issueAttemptHandoff,
} from '../../src/home/lib/runner/attempt-handoff.mjs';
import { replaceAttemptOwner } from '../../src/home/lib/runner/attempt-owner.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const otherRunId = 'da23cedd-6587-4a43-9957-a7fe233ddb09';
const issuedAt = '2026-12-05T19:35:00.000Z';
const acceptedAt = '2026-12-05T19:35:01.000Z';
const launcher = { pid: 123, processStartedAt: 1796499300000.125 };
const worker = { pid: 456, processStartedAt: 1796499300123.25 };
const kernelTests = {
  skip: kernelLockStrategy() === null ? 'no kernel lock strategy on this platform' : false,
};
const immediate = { waitMs: 0, retryMs: 10, answerTimeoutMs: 500 };

function withAttempt(work) {
  return withTempTree('attempt-handoff-', (root) => {
    const runDir = path.join(root, 'project', '2026-12-05_193500.rid1_slug');
    fs.mkdirSync(runDir, { recursive: true });
    publishRunId(runDir, runId);
    return work({ runDir, runId }, path.join(runDir, ATTEMPT_OWNER_FILE));
  });
}

async function assertGateReleased(attempt) {
  const gate = await acquireAttemptGate({ ...attempt, role: 'closer', timing: immediate });
  assert.equal(gate.gated, true);
  await gate.release();
}

function assertCredential(credential, runDir) {
  const { runId, generation, owner, handoff } = readAttemptOwner(runDir).value;
  assert.deepEqual(credential, { runId, generation, ...owner, handoffToken: handoff?.token ?? null });
  assert.ok(Object.isFrozen(credential));
}

test('attempt handoff refusal reasons are fixed and frozen', () => {
  assert.deepEqual(ATTEMPT_HANDOFF_REASONS, {
    fenced: 'fenced', gateTimeout: 'gate-timeout', gateUnsupported: 'gate-unsupported',
  });
  assert.ok(Object.isFrozen(ATTEMPT_HANDOFF_REASONS));
});

test('issue records a pending token that the worker can consume only once', kernelTests, () =>
  withAttempt(async (attempt, file) => {
    let clockReads = 0;
    const issued = await issueAttemptHandoff({ ...attempt, ...launcher, now: () => {
      clockReads++;
      return new Date(issuedAt);
    } });
    assert.deepEqual(issued, { issued: true, token: issued.token, generation: 1, credential: issued.credential });
    assert.equal(clockReads, 1);
    assert.deepEqual(readAttemptOwner(attempt.runDir).value, {
      version: 1, runId, generation: 1, owner: { role: 'launcher', ...launcher },
      handoff: { role: 'worker', token: issued.token, issuedAt }, updatedAt: issuedAt,
    });
    assertCredential(issued.credential, attempt.runDir);
    await assertGateReleased(attempt);

    const accept = { ...attempt, ...worker, token: issued.token, now: () => new Date(acceptedAt) };
    const accepted = await acceptAttemptHandoff(accept);
    assert.deepEqual(accepted, { accepted: true, generation: 2, credential: accepted.credential });
    assert.deepEqual(readAttemptOwner(attempt.runDir).value, {
      version: 1, runId, generation: 2, owner: { role: 'worker', ...worker },
      handoff: null, updatedAt: acceptedAt,
    });
    assertCredential(accepted.credential, attempt.runDir);
    await assertGateReleased(attempt);

    const bytes = fs.readFileSync(file);
    assert.deepEqual(await acceptAttemptHandoff(accept), { accepted: false, reason: 'fenced', state: 'worker' });
    assert.deepEqual(fs.readFileSync(file), bytes);
    await assertGateReleased(attempt);
    assert.deepEqual(await issueAttemptHandoff({ ...attempt, ...launcher }), {
      issued: false, reason: 'fenced', state: 'worker',
    });
    assert.deepEqual(fs.readFileSync(file), bytes);
    await assertGateReleased(attempt);
  }));

test('defaults take this process identity and the current clock on both sides', kernelTests, () =>
  withAttempt(async (attempt) => {
    const issued = await issueAttemptHandoff(attempt);
    assert.equal(issued.issued, true);
    const accepted = await acceptAttemptHandoff({ ...attempt, token: issued.token });
    assert.deepEqual(accepted, { accepted: true, generation: 2, credential: accepted.credential });
    assertCredential(accepted.credential, attempt.runDir);
    const { owner, updatedAt } = readAttemptOwner(attempt.runDir).value;
    assert.deepEqual(owner, { role: 'worker', pid: process.pid, processStartedAt: performance.timeOrigin });
    assert.ok(Math.abs(Date.parse(updatedAt) - Date.now()) < 60_000);
  }));

test('a different or missing token cannot consume a pending handoff', kernelTests, () =>
  withAttempt(async (attempt, file) => {
    await issueAttemptHandoff(attempt);
    await assertGateReleased(attempt);
    const bytes = fs.readFileSync(file);
    for (const token of [otherRunId, '', undefined]) {
      assert.deepEqual(await acceptAttemptHandoff({ ...attempt, token }), {
        accepted: false, reason: 'fenced', state: 'token-mismatch',
      });
      assert.deepEqual(fs.readFileSync(file), bytes);
      await assertGateReleased(attempt);
    }
  }));

test('accepting without an owner record fences the worker without creating a file', kernelTests, () =>
  withAttempt(async (attempt, file) => {
    assert.deepEqual(await acceptAttemptHandoff({ ...attempt, token: otherRunId }), {
      accepted: false, reason: 'fenced', state: 'absent',
    });
    assert.equal(fs.existsSync(file), false);
    await assertGateReleased(attempt);
  }));

test('a closer that takes ownership before publishing intent fences the stale launcher and worker', kernelTests, () =>
  withAttempt(async (attempt, file) => {
    const { token, generation } = await issueAttemptHandoff({ ...attempt, ...launcher });
    const gate = await acquireAttemptGate({ ...attempt, role: 'closer', timing: immediate });
    assert.equal(gate.gated, true);
    try {
      replaceAttemptOwner(attempt.runDir, gate, {
        owner: { role: 'closer', ...worker }, handoff: null, updatedAt: acceptedAt,
      });
    } finally {
      await gate.release();
    }

    const bytes = fs.readFileSync(file);
    assert.equal(readSettlementIntent(attempt.runDir).kind, 'absent');
    assert.deepEqual(await issueAttemptHandoff({ ...attempt, ...launcher }), {
      issued: false, reason: 'fenced', state: 'closer',
    });
    assert.deepEqual(fs.readFileSync(file), bytes);
    await assertGateReleased(attempt);
    assert.deepEqual(await acceptAttemptHandoff({ ...attempt, token }), {
      accepted: false, reason: 'fenced', state: 'closer',
    });
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.deepEqual(readAttemptOwner(attempt.runDir).value, {
      version: 1, runId, generation: generation + 1, owner: { role: 'closer', ...worker },
      handoff: null, updatedAt: acceptedAt,
    });
    await assertGateReleased(attempt);
  }));

test('accept fences invalid and handoff-free launcher records without rewriting their bytes', kernelTests, () =>
  withAttempt(async (attempt, file) => {
    const noHandoff = attemptOwnerBytes({
      version: 1, runId, generation: 1, owner: { role: 'launcher', ...launcher },
      handoff: null, updatedAt: issuedAt,
    });
    for (const [state, bytes] of [['invalid', Buffer.from('{', 'utf8')], ['no-handoff', noHandoff]]) {
      fs.writeFileSync(file, bytes);
      assert.deepEqual(await acceptAttemptHandoff({ ...attempt, token: otherRunId }), {
        accepted: false, reason: 'fenced', state,
      });
      assert.deepEqual(fs.readFileSync(file), bytes);
      await assertGateReleased(attempt);
    }
  }));

test('both operations fence an unreadable owner path and preserve its contents', kernelTests, () =>
  withAttempt(async (attempt, file) => {
    fs.mkdirSync(file);
    const witness = path.join(file, 'witness');
    fs.writeFileSync(witness, 'preserve', 'utf8');
    assert.deepEqual(await issueAttemptHandoff(attempt), {
      issued: false, reason: 'fenced', state: 'unreadable',
    });
    assert.deepEqual(fs.readdirSync(file), ['witness']);
    assert.equal(fs.readFileSync(witness, 'utf8'), 'preserve');
    await assertGateReleased(attempt);
    assert.deepEqual(await acceptAttemptHandoff({ ...attempt, token: otherRunId }), {
      accepted: false, reason: 'fenced', state: 'unreadable',
    });
    assert.deepEqual(fs.readdirSync(file), ['witness']);
    assert.equal(fs.readFileSync(witness, 'utf8'), 'preserve');
    await assertGateReleased(attempt);
  }));

test('issuing again replaces the pending token and fences the older token', kernelTests, () =>
  withAttempt(async (attempt, file) => {
    const first = await issueAttemptHandoff(attempt);
    await assertGateReleased(attempt);
    const second = await issueAttemptHandoff(attempt);
    assert.deepEqual(second, { issued: true, token: second.token, generation: 2, credential: second.credential });
    assertCredential(second.credential, attempt.runDir);
    assert.notEqual(second.token, first.token);
    const { value, bytes } = readAttemptOwner(attempt.runDir);
    assert.equal(value.generation, 2);
    assert.deepEqual(value.owner, { role: 'launcher', pid: process.pid, processStartedAt: performance.timeOrigin });
    assert.equal(value.handoff.token, second.token);
    await assertGateReleased(attempt);

    assert.deepEqual(await acceptAttemptHandoff({ ...attempt, token: first.token }), {
      accepted: false, reason: 'fenced', state: 'token-mismatch',
    });
    assert.deepEqual(fs.readFileSync(file), bytes);
    await assertGateReleased(attempt);
  }));

for (const [field, value] of Object.entries(worker)) {
  test(`issue fences a launcher with a different ${field}`, kernelTests, () =>
    withAttempt(async (attempt, file) => {
      assert.equal((await issueAttemptHandoff({ ...attempt, ...launcher })).issued, true);
      const bytes = fs.readFileSync(file);
      assert.deepEqual(await issueAttemptHandoff({ ...attempt, ...launcher, [field]: value }), {
        issued: false, reason: 'fenced', state: 'foreign-launcher',
      });
      assert.deepEqual(fs.readFileSync(file), bytes);
      await assertGateReleased(attempt);
    }));
}

test('issue fences an invalid owner record and releases the gate', kernelTests, () =>
  withAttempt(async (attempt, file) => {
    const bytes = Buffer.from('{', 'utf8');
    fs.writeFileSync(file, bytes);
    assert.deepEqual(await issueAttemptHandoff(attempt), { issued: false, reason: 'fenced', state: 'invalid' });
    assert.deepEqual(fs.readFileSync(file), bytes);
    await assertGateReleased(attempt);
  }));

test('issue propagates an owner replacement refusal for a mismatched run ID and releases the gate', kernelTests, () =>
  withAttempt(async (attempt, file) => {
    const foreign = attemptOwnerBytes({
      version: 1, runId: otherRunId, generation: 1, owner: { role: 'launcher', ...launcher },
      handoff: null, updatedAt: issuedAt,
    });
    fs.writeFileSync(file, foreign);
    await assert.rejects(issueAttemptHandoff({ ...attempt, ...launcher }), {
      code: 'EATTEMPTOWNER', message: /owner record run ID does not match/,
    });
    assert.deepEqual(fs.readFileSync(file), foreign);
    await assertGateReleased(attempt);
  }));

const close = {
  finishedAt: acceptedAt, endCause: 'abandoned', endCauseReason: null,
  recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
  reply: 'FAIL - owner gone',
};
const closeBytes = settlementCloseBytes({ version: 1, runId, ...close });
const intentBytes = settlementIntentBytes({
  version: 1, runId, ownerGeneration: 2,
  proof: { kind: 'owner_gone', ownerRole: 'launcher', ownerPid: launcher.pid, ownerGeneration: 1, identity: 'dead' },
  verdict: { status: 'FAIL', finished_at: acceptedAt },
  statusPatch: { state: 'abandoned', status: 'FAIL', finished_at: acceptedAt }, close,
});

for (const [name, read, presentBytes] of [
  [SETTLEMENT_INTENT_FILE, readSettlementIntent, intentBytes],
  [SETTLEMENT_CLOSE_FILE, readSettlementClose, closeBytes],
]) {
  for (const kind of ['present', 'invalid', 'unreadable']) {
    test(`both operations fence a matching handoff when ${name} is ${kind}`, kernelTests, () =>
      withAttempt(async (attempt, file) => {
        const { runDir } = attempt;
        const { issued, token } = await issueAttemptHandoff({ ...attempt, ...launcher });
        assert.equal(issued, true);
        const evidence = path.join(runDir, name);
        if (kind === 'unreadable') fs.mkdirSync(evidence);
        else fs.writeFileSync(evidence, kind === 'present' ? presentBytes : Buffer.from('{', 'utf8'));
        assert.equal(read(runDir).kind, kind);

        const bytes = fs.readFileSync(file);
        assert.deepEqual(await issueAttemptHandoff({ ...attempt, ...launcher }), {
          issued: false, reason: 'fenced', state: 'terminal-evidence',
        });
        assert.deepEqual(fs.readFileSync(file), bytes);
        await assertGateReleased(attempt);
        assert.deepEqual(await acceptAttemptHandoff({ ...attempt, ...worker, token }), {
          accepted: false, reason: 'fenced', state: 'terminal-evidence',
        });
        assert.deepEqual(fs.readFileSync(file), bytes);
        await assertGateReleased(attempt);
      }));
  }
}

test('terminal evidence prevents first issuance when there is no owner record', kernelTests, () =>
  withAttempt(async (attempt, file) => {
    fs.writeFileSync(path.join(attempt.runDir, SETTLEMENT_CLOSE_FILE), closeBytes);
    assert.deepEqual(await issueAttemptHandoff(attempt), {
      issued: false, reason: 'fenced', state: 'terminal-evidence',
    });
    assert.equal(fs.existsSync(file), false);
    await assertGateReleased(attempt);
  }));

test('both operations time out with the current holder when a closer holds the gate', kernelTests, () =>
  withAttempt(async (attempt, file) => {
    const gate = await acquireAttemptGate({ ...attempt, role: 'closer', timing: immediate });
    assert.equal(gate.gated, true);
    try {
      const gateOptions = { timing: { ...immediate, waitMs: 50 } };
      const issued = await issueAttemptHandoff({ ...attempt, gateOptions });
      assert.deepEqual(issued, { issued: false, reason: 'gate-timeout', holder: issued.holder });
      assert.equal(issued.holder.pid, process.pid);
      assert.equal(issued.holder.role, 'closer');
      assert.equal(issued.holder.runId, runId);
      assert.deepEqual(await acceptAttemptHandoff({ ...attempt, token: otherRunId, gateOptions }), {
        accepted: false, reason: 'gate-timeout', holder: issued.holder,
      });
      assert.equal(fs.existsSync(file), false);
    } finally {
      await gate.release();
    }
    await assertGateReleased(attempt);
  }));

test('both operations refuse an unsupported platform without creating a record', () =>
  withAttempt(async (attempt, file) => {
    const gateOptions = { platform: 'darwin' };
    assert.deepEqual(await issueAttemptHandoff({ ...attempt, gateOptions }), {
      issued: false, reason: 'gate-unsupported',
    });
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(await acceptAttemptHandoff({ ...attempt, token: otherRunId, gateOptions }), {
      accepted: false, reason: 'gate-unsupported',
    });
    assert.equal(fs.existsSync(file), false);
  }));
