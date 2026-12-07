/** OW-098 D22 requires a recoverable closer takeover that preserves existing terminal evidence byte for byte. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HEARTBEAT_FILE } from '../../src/home/lib/heartbeat.mjs';
import { kernelLockStrategy } from '../../src/home/lib/kernel-lock.mjs';
import { ATTEMPT_OWNER_FILE, attemptOwnerBytes, readAttemptOwner } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_CLOSE_FILE, settlementCloseBytes } from '../../src/home/lib/meta/run-settlement-close.mjs';
import {
  SETTLEMENT_INTENT_FILE, readSettlementIntent, settlementIntentBytes,
} from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { writeFailure } from '../../src/home/lib/meta/run-state.mjs';
import { tryAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { acceptAttemptHandoff, issueAttemptHandoff } from '../../src/home/lib/runner/attempt-handoff.mjs';
import { closeMarkedAttemptExternally } from '../../src/home/lib/runner/external-close.mjs';
import { publishRunId, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const otherRunId = 'da23cedd-6587-4a43-9957-a7fe233ddb09';
const startedAt = '2026-12-05T19:35:00.000Z';
const finishedAt = '2026-12-05T19:35:01.000Z';
const launcher = { pid: 123, processStartedAt: Date.parse(startedAt) };
const kernelTests = { skip: kernelLockStrategy() === null ? 'no kernel lock strategy on this platform' : false };
const recoveryDecision = { disposition: 'not_applicable', childRunId: null, reason: null };
const options = {
  agent: 'codex-build', reason: 'Owner disappeared — inspect the run', action: 'fail-no-result',
  extraLines: ['Log: inspect the recorded events'], now: () => new Date(finishedAt),
};
const priorClose = {
  finishedAt, endCause: 'infrastructure_failure', endCauseReason: null, recoveryDecision,
  reply: 'FAIL — previous intent',
};
const priorIntent = {
  version: 1, runId, ownerGeneration: 2,
  proof: { kind: 'owner_gone', ownerRole: 'launcher', ownerPid: launcher.pid, ownerGeneration: 1, identity: 'dead' },
  verdict: { status: 'FAIL', finished_at: finishedAt },
  statusPatch: { state: 'failed', status: 'FAIL', finished_at: finishedAt },
  close: priorClose,
};
const terminalFiles = ['meta.json', 'status.json', SETTLEMENT_CLOSE_FILE, 'reply.txt', SETTLEMENT_SEAL_FILE, SETTLEMENT_FILE];

const write = (dir, name, data) => fs.writeFileSync(path.join(dir, name), data, 'utf8');
const read = (dir, name) => fs.readFileSync(path.join(dir, name));
const snapshot = (dir) => Object.fromEntries(fs.readdirSync(dir, { withFileTypes: true })
  .map((entry) => [entry.name, entry.isDirectory() ? snapshot(path.join(dir, entry.name)) : read(dir, entry.name)]));
const unresolved = (reason) => ({ outcome: 'unresolved', reason });
const dead = { kill() { throw Object.assign(new Error('no such process'), { code: 'ESRCH' }); } };
const alive = { kill() {}, probe: () => launcher.processStartedAt };
const foreign = { kill() {}, probe: () => launcher.processStartedAt + 60_000 };

function withAttempt(work, { marked = true } = {}) {
  return withTempTree('external-close-', (root) => {
    const runDir = path.join(root, 'project', '2026-12-05_193500.rid1_external');
    fs.mkdirSync(runDir, { recursive: true });
    publishRunId(runDir, runId);
    write(runDir, 'status.json', JSON.stringify({
      state: 'running', pid: 987, retention: { bytes_freed: 123, runs: 1, days: 7 },
      ...(marked && { settlement_generation: 1 }),
    }));
    if (marked) write(runDir, RUN_REGISTRATION_FILE, runRegistrationBytes({
      version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4g6c1', agent: options.agent,
      registeredAt: startedAt, requestedModel: 'test-model', requestedModelSource: 'family',
      repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
    }));
    write(runDir, 'worker.json', '{"phase":"build"}\n');
    write(runDir, 'env.json', '{"fixture":"é"}\n');
    write(runDir, 'events.jsonl', '{}\n');
    write(runDir, 'stderr.log', 'stderr\n');
    write(runDir, HEARTBEAT_FILE, 'fresh\n');
    return work({ runDir, runId }, root);
  });
}

async function seedOwner(attempt) {
  const issued = await issueAttemptHandoff({ ...attempt, ...launcher, now: () => new Date(startedAt) });
  assert.equal(issued.issued, true);
  return issued;
}

async function assertGateReleased(attempt) {
  const gate = await tryAttemptGate({ ...attempt, role: 'closer' });
  assert.equal(gate.gated, true);
  await gate.release();
}

function assertCloser(runDir, generation, identity = { pid: process.pid, processStartedAt: performance.timeOrigin }) {
  assert.deepEqual(readAttemptOwner(runDir).value, {
    version: 1, runId, generation, owner: { role: 'closer', ...identity },
    handoff: null, updatedAt: finishedAt,
  });
}

function unreadable(dir, file) {
  const evidence = path.join(dir, file);
  fs.mkdirSync(evidence);
  write(evidence, 'witness', 'unchanged\n');
}

test('a busy gate defers immediately and preserves the whole attempt', kernelTests, () => withAttempt(async (attempt) => {
  await seedOwner(attempt);
  const { runDir } = attempt;
  const gate = await tryAttemptGate({ ...attempt, role: 'worker' });
  assert.equal(gate.gated, true);
  try {
    const before = snapshot(runDir);
    const start = performance.now();
    const result = await closeMarkedAttemptExternally(runDir, options);
    assert.deepEqual(result, { outcome: 'deferred' });
    assert.ok(Object.isFrozen(result));
    assert.ok(performance.now() - start < 2_000, 'closer must use the nonblocking gate');
    assert.deepEqual(snapshot(runDir), before);
  } finally {
    await gate.release();
  }
}));

test('an unsupported gate preserves the whole attempt', () => withAttempt(async ({ runDir }) => {
  const before = snapshot(runDir);
  const result = await closeMarkedAttemptExternally(runDir, { ...options, gateOptions: { platform: 'darwin' } });
  assert.deepEqual(result, unresolved('gate-unsupported'));
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(snapshot(runDir), before);
}));

test('a modern run with a recorded ID and no settlement marker stays untouched', kernelTests, () => withAttempt(async (attempt) => {
  const { runDir } = attempt;
  await seedOwner(attempt);
  const before = snapshot(runDir);
  assert.deepEqual(await closeMarkedAttemptExternally(runDir, { ...options, identityOptions: dead }),
    unresolved('unmarked'));
  assert.deepEqual(snapshot(runDir), before);
  await assertGateReleased(attempt);
}, { marked: false }));

for (const [label, prepare, expected, probes = []] of [
  ['intent with a conflicting verdict', (dir) => {
    write(dir, ATTEMPT_OWNER_FILE, attemptOwnerBytes({
      ...readAttemptOwner(dir).value, generation: 2, owner: { role: 'closer', ...launcher }, handoff: null,
    }));
    write(dir, SETTLEMENT_INTENT_FILE, settlementIntentBytes(priorIntent));
    write(dir, 'meta.json', '{"status":"FAIL"}\n');
  }, { outcome: 'refused', reason: 'intent-prefix-conflict', stage: 'verdict' }, [[launcher.pid, 0]]],
  ['intent unreadable', (dir) => unreadable(dir, SETTLEMENT_INTENT_FILE), { outcome: 'refused', reason: 'intent-invalid' }],
  ['intent invalid', (dir) => write(dir, SETTLEMENT_INTENT_FILE, '{'), { outcome: 'refused', reason: 'intent-invalid' }],
  ['intent for another run', (dir) => write(dir, SETTLEMENT_INTENT_FILE,
    settlementIntentBytes({ ...priorIntent, runId: otherRunId })), { outcome: 'refused', reason: 'intent-invalid' }],
  ['close present without a verdict', (dir) => write(dir, SETTLEMENT_CLOSE_FILE,
    settlementCloseBytes({ version: 1, runId, ...priorClose })), { outcome: 'refused', reason: 'verdict-invalid' }],
  ['close unreadable', (dir) => unreadable(dir, SETTLEMENT_CLOSE_FILE), { outcome: 'refused', reason: 'close-invalid' }],
  ['close invalid', (dir) => write(dir, SETTLEMENT_CLOSE_FILE, '{'), { outcome: 'refused', reason: 'close-invalid' }],
  ['close for another run', (dir) => write(dir, SETTLEMENT_CLOSE_FILE,
    settlementCloseBytes({ version: 1, runId: otherRunId, ...priorClose })), { outcome: 'refused', reason: 'close-invalid' }],
  ['verdict present', (dir) => write(dir, 'meta.json', '  { "status": "OK" }\r\n'),
    { outcome: 'refused', reason: 'close-facts-missing' }],
  ['owner absent', null, unresolved('owner-absent')],
  ['owner unreadable', (dir) => {
    fs.renameSync(path.join(dir, ATTEMPT_OWNER_FILE), path.join(dir, 'original-owner.json'));
    unreadable(dir, ATTEMPT_OWNER_FILE);
  }, unresolved('owner-unreadable')],
  ['owner invalid', (dir) => write(dir, ATTEMPT_OWNER_FILE, '{'), unresolved('owner-invalid')],
  ['owner for another run', (dir) => write(dir, ATTEMPT_OWNER_FILE, attemptOwnerBytes({
    ...readAttemptOwner(dir).value, runId: otherRunId,
  })), unresolved('owner-run-id-mismatch')],
]) {
  test(`${label} preserves every file and only probes the writer when required`, kernelTests, (t) => withAttempt(async (attempt) => {
    const { runDir } = attempt;
    if (prepare) {
      await seedOwner(attempt);
      prepare(runDir);
    }
    const before = snapshot(runDir);
    const kill = t.mock.fn(dead.kill);
    const result = await closeMarkedAttemptExternally(runDir, { ...options, identityOptions: { kill } });
    assert.deepEqual(result, expected);
    assert.ok(Object.isFrozen(result));
    assert.deepEqual(kill.mock.calls.map(({ arguments: args }) => args), probes);
    assert.deepEqual(snapshot(runDir), before);
    await assertGateReleased(attempt);
  }));
}

for (const [identity, identityOptions, expected] of [
  ['alive', alive, { outcome: 'owner-alive' }],
  ['unverified', { ...alive, probe: () => null }, unresolved('identity-unverified')],
]) {
  test(`a recorded ${identity} owner is preserved`, kernelTests, () => withAttempt(async (attempt) => {
    await seedOwner(attempt);
    const { runDir } = attempt;
    const before = snapshot(runDir);
    const result = await closeMarkedAttemptExternally(runDir, { ...options, identityOptions });
    assert.deepEqual(result, expected);
    assert.ok(Object.isFrozen(result));
    assert.deepEqual(snapshot(runDir), before);
    await assertGateReleased(attempt);
  }));
}

for (const [identity, identityOptions] of Object.entries({ dead, foreign })) {
  test(`a ${identity} owner is fenced and the published intent matches writeFailure`, kernelTests, (t) =>
    withAttempt(async (attempt, root) => {
      const { runDir } = attempt;
      const { generation } = await seedOwner(attempt);
      const before = snapshot(runDir);
      const expectedDir = path.join(root, 'expected', 'project', path.basename(runDir));
      fs.cpSync(runDir, expectedDir, { recursive: true });
      const kill = t.mock.fn(identityOptions.kill);
      const deliverReply = t.mock.fn(async () => {
        assert.deepEqual(await tryAttemptGate({ ...attempt, role: 'worker' }), { gated: false, busy: true });
        if (identity === 'foreign') throw new Error('delivery failed');
      });
      const result = await closeMarkedAttemptExternally(runDir, { ...options, identityOptions: { ...identityOptions, kill }, deliverReply });
      assert.deepEqual(kill.mock.calls.map(({ arguments: args }) => args), [[launcher.pid, 0]]);
      assert.ok(Object.isFrozen(result));
      assertCloser(runDir, generation + 1);
      t.mock.timers.enable({ apis: ['Date'], now: Date.parse(finishedAt) });
      const { meta, reply } = writeFailure(expectedDir, options.agent, options.reason, options);
      const expected = {
        ...priorIntent,
        ownerGeneration: generation + 1,
        proof: { ...priorIntent.proof, ownerGeneration: generation, identity },
        verdict: meta,
        close: { ...priorClose, endCause: 'abandoned', reply: reply.replace(`Run: ${expectedDir}`, `Run: ${runDir}`) },
      };
      assert.match(reply, /Retention: freed/);
      assert.deepEqual(result, { outcome: 'closed', intent: expected, reply: expected.close.reply, replayed: false,
        ...(identity === 'foreign' && { delivery: 'failed' }) });
      const saved = readSettlementIntent(runDir);
      assert.deepEqual(saved, { kind: 'present', value: expected, bytes: settlementIntentBytes(expected) });
      const published = {
        ...before, [ATTEMPT_OWNER_FILE]: read(runDir, ATTEMPT_OWNER_FILE), [SETTLEMENT_INTENT_FILE]: saved.bytes,
        ...Object.fromEntries(terminalFiles.map((file) => [file, read(runDir, file)])),
      };
      assert.deepEqual(await closeMarkedAttemptExternally(runDir, { deliverReply }), { outcome: 'already_receipted' });
      assert.deepEqual(deliverReply.mock.calls.map(({ arguments: args }) => args), [[expected.close.reply]]);
      assert.deepEqual(snapshot(runDir), published);
      await assertGateReleased(attempt);
    }));
}

for (const [label, invalid, error] of [
  ['timestamp', { now: () => ({ toISOString: () => 'invalid timestamp' }) }, /verdict.finished_at/],
  ['agent', { agent: undefined }, /requires an agent/],
  ['reason', { reason: undefined }, /requires a reason/],
]) {
  test(`an invalid ${label} is rejected before replacing the owner and releases the gate`, kernelTests, () =>
    withAttempt(async (attempt) => {
      const { runDir } = attempt;
      await seedOwner(attempt);
      const before = snapshot(runDir);
      await assert.rejects(closeMarkedAttemptExternally(runDir, { ...options, ...invalid, identityOptions: dead }), error);
      assert.deepEqual(snapshot(runDir), before);
      await assertGateReleased(attempt);
    }));
}

for (const [file, reason] of [[SETTLEMENT_INTENT_FILE, 'intent-invalid'], [SETTLEMENT_CLOSE_FILE, 'close-invalid']]) {
  test(`an existing ${file} that reads as ENOENT still prevents takeover`, kernelTests, (t) =>
    withAttempt(async (attempt) => {
      const { runDir } = attempt;
      await seedOwner(attempt);
      write(runDir, file, 'unreadable evidence');
      const before = snapshot(runDir);
      const readFile = fs.readFileSync;
      const readError = t.mock.method(fs, 'readFileSync', (name, ...args) => {
        if (name === path.join(runDir, file)) throw Object.assign(new Error('dangling entry'), { code: 'ENOENT' });
        return readFile(name, ...args);
      });
      assert.deepEqual(await closeMarkedAttemptExternally(runDir, { ...options, identityOptions: dead }), { outcome: 'refused', reason });
      readError.mock.restore();
      assert.deepEqual(snapshot(runDir), before);
      await assertGateReleased(attempt);
    }));
}

test('the run ID is checked again after taking the gate', kernelTests, (t) => withAttempt(async (attempt) => {
  const { runDir } = attempt;
  await seedOwner(attempt);
  const before = snapshot(runDir);
  const readFile = fs.readFileSync;
  let idReads = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === path.join(runDir, RUN_ID_FILE) && ++idReads === 2) {
      write(runDir, RUN_ID_FILE, JSON.stringify({ version: 1, runId: otherRunId }));
    }
    return readFile(file, ...args);
  });
  assert.deepEqual(await closeMarkedAttemptExternally(runDir, { ...options, identityOptions: dead }),
    unresolved('run-id-changed'));
  assert.deepEqual(snapshot(runDir), { ...before, [RUN_ID_FILE]: read(runDir, RUN_ID_FILE) });
  await assertGateReleased(attempt);
}));

test('a competing intent survives a publication conflict byte for byte', kernelTests, (t) => withAttempt(async (attempt) => {
  const { runDir } = attempt;
  const { generation } = await seedOwner(attempt);
  const before = snapshot(runDir);
  const rival = settlementIntentBytes(priorIntent);
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (to === path.join(runDir, SETTLEMENT_INTENT_FILE)) write(runDir, SETTLEMENT_INTENT_FILE, rival);
    return link(from, to);
  });
  assert.deepEqual(await closeMarkedAttemptExternally(runDir, { ...options, identityOptions: dead }),
    unresolved('intent-conflict'));
  assertCloser(runDir, generation + 1);
  assert.deepEqual(snapshot(runDir), {
    ...before, [ATTEMPT_OWNER_FILE]: read(runDir, ATTEMPT_OWNER_FILE), [SETTLEMENT_INTENT_FILE]: rival,
  });
  await assertGateReleased(attempt);
}));

test('a dead closer fenced before intent publication can be replaced while stale handoffs stay fenced', kernelTests, (t) =>
  withAttempt(async (attempt) => {
    const { runDir } = attempt;
    const { token, generation } = await seedOwner(attempt);
    const before = snapshot(runDir);
    const first = { pid: 456, processStartedAt: launcher.processStartedAt + 500 };
    const link = fs.linkSync;
    const failure = t.mock.method(fs, 'linkSync', (from, to) => {
      if (to === path.join(runDir, SETTLEMENT_INTENT_FILE)) {
        assertCloser(runDir, generation + 1, first);
        throw Object.assign(new Error('injected intent publication failure'), { code: 'EIO' });
      }
      return link(from, to);
    });
    await assert.rejects(closeMarkedAttemptExternally(runDir, { ...options, ...first, identityOptions: dead }),
      { code: 'EIO' });
    failure.mock.restore();
    assertCloser(runDir, generation + 1, first);
    const fenced = { ...before, [ATTEMPT_OWNER_FILE]: read(runDir, ATTEMPT_OWNER_FILE) };
    assert.deepEqual(snapshot(runDir), fenced);
    await assertGateReleased(attempt);

    const assertStaleHandoffsFenced = async () => {
      assert.deepEqual(await issueAttemptHandoff({ ...attempt, ...launcher }),
        { issued: false, reason: 'fenced', state: 'closer' });
      assert.deepEqual(await acceptAttemptHandoff({ ...attempt, token }),
        { accepted: false, reason: 'fenced', state: 'closer' });
    };
    await assertStaleHandoffsFenced();
    assert.deepEqual(await closeMarkedAttemptExternally(runDir, {
      ...options, identityOptions: { ...alive, probe: () => first.processStartedAt },
    }), { outcome: 'owner-alive' });
    assert.deepEqual(snapshot(runDir), fenced);

    const kill = t.mock.fn(dead.kill);
    const successor = await closeMarkedAttemptExternally(runDir, { ...options, identityOptions: { kill } });
    assert.deepEqual(successor, { outcome: 'closed', intent: successor.intent, reply: successor.intent.close.reply, replayed: false });
    assert.equal(successor.intent.ownerGeneration, generation + 2);
    assert.deepEqual(kill.mock.calls.map(({ arguments: args }) => args), [[first.pid, 0]]);
    assert.deepEqual(successor.intent.proof, {
      kind: 'owner_gone', ownerRole: 'closer', ownerPid: first.pid, ownerGeneration: generation + 1, identity: 'dead',
    });
    assertCloser(runDir, generation + 2);
    assert.deepEqual(readSettlementIntent(runDir).value, successor.intent);
    const recovered = snapshot(runDir);
    await assertStaleHandoffsFenced();
    assert.deepEqual(snapshot(runDir), recovered);
    await assertGateReleased(attempt);
  }));

// D22's pre-mortem covers each published artifact before the receipt is complete.
for (const [index, stage] of ['verdict', 'status', 'close', 'reply', 'seal'].entries()) {
  test(`a successor replays the frozen intent after the ${stage} write`, kernelTests, (t) =>
    withAttempt(async ({ runDir, runId }, root) => {
      await seedOwner({ runDir, runId });
      const departedPid = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));
      const reference = path.join(root, 'reference', path.basename(runDir));
      fs.cpSync(runDir, reference, { recursive: true });
      const operation = index < 2 ? 'renameSync' : 'linkSync';
      const publish = fs[operation];
      const interrupt = t.mock.method(fs, operation, (from, to) => {
        publish(from, to);
        if (to === path.join(runDir, terminalFiles[index])) throw new Error(`interrupted after ${stage}`);
      });
      const deliverReply = t.mock.fn();
      assert.deepEqual(await closeMarkedAttemptExternally(runDir, {
        ...options, pid: departedPid, identityOptions: dead, deliverReply,
      }), unresolved(`apply-${stage}`));
      interrupt.mock.restore();
      assert.equal(deliverReply.mock.callCount(), 0);
      const partial = snapshot(runDir);
      const { bytes } = readSettlementIntent(runDir);
      write(reference, SETTLEMENT_INTENT_FILE, bytes);
      write(reference, ATTEMPT_OWNER_FILE, partial[ATTEMPT_OWNER_FILE]);
      assert.deepEqual(await closeMarkedAttemptExternally(reference, { identityOptions: dead }),
        { outcome: 'settled', proof: 'owner_gone' });
      const successor = await closeMarkedAttemptExternally(runDir, { deliverReply });
      assert.deepEqual(successor, stage === 'seal' ? { outcome: 'receipted' } : { outcome: 'settled', proof: 'owner_gone' });
      assert.equal(deliverReply.mock.callCount(), 0);
      for (const file of terminalFiles.slice(0, index + 1)) assert.deepEqual(read(runDir, file), partial[file], file);
      assert.deepEqual(snapshot(runDir), snapshot(reference));
    }));
}
