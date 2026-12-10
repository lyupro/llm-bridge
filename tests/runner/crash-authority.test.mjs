/** Verifies D22 crash publication with and without process-local terminal authority. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { kernelLockStrategy } from '../../src/home/lib/kernel-lock.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { parseSettlementCloseBytes, SETTLEMENT_CLOSE_FILE } from '../../src/home/lib/meta/run-settlement-close.mjs';
import { SETTLEMENT_INTENT_FILE } from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { acquireTerminalAuthority, liveTerminalAuthority } from '../../src/home/lib/runner/attempt-authority.mjs';
import { acquireAttemptGate, ATTEMPT_GATE_TIMING } from '../../src/home/lib/runner/attempt-gate.mjs';
import { issueAttemptHandoff, acceptAttemptHandoff } from '../../src/home/lib/runner/attempt-handoff.mjs';
import { replaceAttemptOwner } from '../../src/home/lib/runner/attempt-owner.mjs';
import { crashAuthority } from '../../src/home/lib/runner/crash-authority.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { recordOwnedCrashClose } from '../../src/home/lib/runner/run-attempt-close.mjs';
import { attemptCredentialFor, recordAttemptCredential } from '../../src/home/lib/runner/run-context.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const at = '2026-12-05T19:35:00.000Z';
const agent = 'codex-scout';
const frozenReply = 'OK — frozen worker reply\nSecond line';
const kernelTests = { skip: kernelLockStrategy() === null ? 'no kernel lock strategy on this platform' : false };
const timing = { ...ATTEMPT_GATE_TIMING, waitMs: 3_000 };
const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8');

function withAttempt(work) {
  return withTempTree('crash-authority-', (root) => {
    const runDir = path.join(root, '2026-12-05_193500.rid1_crash');
    fs.mkdirSync(runDir);
    publishRunId(runDir, runId);
    fs.writeFileSync(path.join(runDir, 'status.json'), JSON.stringify({
      state: 'running', settlement_generation: 1, agent,
    }), 'utf8');
    fs.writeFileSync(path.join(runDir, RUN_REGISTRATION_FILE), runRegistrationBytes({
      version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4g5e',
      agent, registeredAt: at, requestedModel: 'test-model', requestedModelSource: 'family',
      repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
    }));
    return work(runDir);
  });
}

function withOwner(work) {
  return withAttempt(async (runDir) => {
    const issued = await issueAttemptHandoff({ runDir, runId });
    assert.equal(issued.issued, true);
    const admitted = await acceptAttemptHandoff({ runDir, runId, token: issued.token });
    assert.equal(admitted.accepted, true);
    return work(runDir, admitted.credential);
  });
}

async function assertGateFree(runDir) {
  const gate = await acquireAttemptGate({ runDir, runId, role: 'closer', timing });
  try {
    assert.equal(gate.gated, true);
  } finally {
    await gate.release?.();
  }
}

test('an absent marker keeps the crash unmarked', () =>
  withTempTree('crash-unmarked-', async (runDir) => {
    assert.deepEqual(await crashAuthority(runDir), { kind: 'unmarked' });
  }));

test('an invalid registration denies crash authority', () =>
  withAttempt(async (runDir) => {
    fs.writeFileSync(path.join(runDir, RUN_REGISTRATION_FILE), '{', 'utf8');
    assert.deepEqual(await crashAuthority(runDir), { kind: 'denied', reason: 'marker-integrity' });
  }));

test('a live authority is borrowed without acquiring a second gate', kernelTests, () =>
  withOwner(async (runDir, credential) => {
    const held = await acquireTerminalAuthority({ runDir, credential });
    let crash;
    try {
      assert.equal(held.authorized, true);
      const start = performance.now();
      crash = await crashAuthority(runDir);
      assert.deepEqual(crash, { kind: 'authorized', gate: held.gate, release: held.release, borrowed: true });
      assert.ok(performance.now() - start < 750);
      await crash.release();
      assert.equal(liveTerminalAuthority(runDir), null);
      await assertGateFree(runDir);
    } finally {
      await crash?.release?.();
      await held.release?.();
    }
  }));

test('borrowing rechecks the owner and releases the gate on denial', kernelTests, () =>
  withOwner(async (runDir, credential) => {
    const held = await acquireTerminalAuthority({ runDir, credential });
    try {
      assert.equal(held.authorized, true);
      replaceAttemptOwner(runDir, held.gate, {
        owner: { role: 'closer', pid: process.pid, processStartedAt: performance.timeOrigin },
        handoff: null, updatedAt: at,
      });
      assert.deepEqual(await crashAuthority(runDir), { kind: 'denied', reason: 'owner-mismatch' });
      assert.equal(liveTerminalAuthority(runDir), null);
      await assertGateFree(runDir);
    } finally {
      await held.release?.();
    }
  }));

test('crash authority refuses immediately during this process’s acquisition and release', kernelTests, () =>
  withOwner(async (runDir, credential) => {
    const acquiring = acquireTerminalAuthority({ runDir, credential, gateOptions: { timing } });
    const assertPending = async () => {
      const start = performance.now();
      assert.deepEqual(await crashAuthority(runDir), { kind: 'denied', reason: 'already-held' });
      assert.ok(performance.now() - start < 750, 'a pending authority must not consume the gate wait');
    };
    try {
      await assertPending();
      const held = await acquiring;
      assert.equal(held.authorized, true);
      const releasing = held.release();
      await assertPending();
      await releasing;
    } finally {
      await (await acquiring).release?.();
    }
  }));

test('the credential for the resolved folder can acquire and release authority once', kernelTests, () =>
  withOwner(async (runDir, credential) => {
    assert.equal(attemptCredentialFor(runDir), null);
    recordAttemptCredential(`${runDir}${path.sep}.`, credential);
    assert.equal(attemptCredentialFor(runDir), credential);
    assert.equal(attemptCredentialFor(path.dirname(runDir)), null);
    const crash = await crashAuthority(runDir);
    try {
      assert.equal(crash.kind, 'authorized');
      assert.equal(crash.borrowed, false);
      assert.equal(crash.gate, liveTerminalAuthority(runDir).gate);
    } finally {
      await crash.release?.();
    }
    await assertGateFree(runDir);
  }));

test('a stale saved credential denies authority and releases the gate', kernelTests, () =>
  withOwner(async (runDir, credential) => {
    recordAttemptCredential(runDir, { ...credential, generation: credential.generation - 1 });
    assert.deepEqual(await crashAuthority(runDir), { kind: 'denied', reason: 'owner-mismatch' });
    await assertGateFree(runDir);
  }));

test('a marked attempt without a saved credential denies authority', () =>
  withAttempt(async (runDir) => {
    assert.deepEqual(await crashAuthority(runDir), { kind: 'denied', reason: 'missing-credential' });
  }));

test('recordOwnedCrashClose refuses an actual gate held for a different directory', kernelTests, () =>
  withAttempt((runDir) => withAttempt(async (otherDir) => {
    const gate = await acquireAttemptGate({ runDir: otherDir, runId, role: 'worker', timing });
    try {
      assert.equal(gate.gated, true);
      assert.deepEqual(recordOwnedCrashClose(runDir, {
        gate, repliesToFile: true, reply: 'FAIL - runner crashed',
        observations: { finishedAt: at, endCause: 'infrastructure_failure',
          recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null } },
      }), { recorded: false });
      assert.equal(fs.existsSync(path.join(runDir, SETTLEMENT_CLOSE_FILE)), false);
    } finally {
      await gate.release?.();
    }
  })));

const lib = (file) => JSON.stringify(new URL(`../../src/home/lib/${file}.mjs`, import.meta.url).href);

function crashWorker(runDir, {
  staleCredential = null, secondary = false, releaseDuringCrash = false, evidence = null, releaseBeforeCrash = false,
} = {}) {
  const code = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    import { installRunnerCrashBoundary } from ${lib('run-codex')};
    import { acquireTerminalAuthority, liveTerminalAuthority } from ${lib('runner/attempt-authority')};
    import { issueAttemptHandoff, acceptAttemptHandoff } from ${lib('runner/attempt-handoff')};
    import { recordOwnedCrashClose } from ${lib('runner/run-attempt-close')};
    import { ownAttempt, recordAttemptCredential, setRun, setWorkerDir } from ${lib('runner/run-context')};
    import { settlementIntentBytes } from ${lib('meta/run-settlement-intent')};
    const runDir = ${JSON.stringify(runDir)};
    const runId = ${JSON.stringify(runId)};
    const stale = JSON.parse(fs.readFileSync(0, 'utf8'));
    setWorkerDir(runDir);
    setRun(runDir, ${JSON.stringify(agent)});
    let releaseAuthority;
    if (stale) {
      recordAttemptCredential(runDir, stale);
    } else {
      const issued = await issueAttemptHandoff({ runDir, runId });
      assert.equal(issued.issued, true);
      const { accepted, credential } = await acceptAttemptHandoff({ runDir, runId, token: issued.token });
      assert.equal(accepted, true);
      ownAttempt(runDir);
      recordAttemptCredential(runDir, credential);
      const authority = await acquireTerminalAuthority({ runDir, credential });
      assert.equal(authority.authorized, true);
      releaseAuthority = authority.release;
      const finishedAt = ${JSON.stringify(at)};
      const recoveryDecision = { disposition: 'not_applicable', childRunId: null, reason: null };
      const evidence = ${JSON.stringify(evidence)};
      if (evidence === 'close') {
        assert.deepEqual(recordOwnedCrashClose(runDir, {
          gate: authority.gate, repliesToFile: true, reply: ${JSON.stringify(frozenReply)},
          observations: { finishedAt, endCause: 'infrastructure_failure', recoveryDecision },
        }), { recorded: true });
      } else if (evidence === 'intent') {
        fs.writeFileSync(path.join(runDir, ${JSON.stringify(SETTLEMENT_INTENT_FILE)}), settlementIntentBytes({
          version: 1, runId, ownerGeneration: credential.generation + 1,
          proof: { kind: 'owner_gone', ownerRole: 'worker', ownerPid: process.pid,
            ownerGeneration: credential.generation, identity: 'dead' },
          verdict: { status: 'FAIL', finished_at: finishedAt },
          statusPatch: { state: 'abandoned', status: 'FAIL', finished_at: finishedAt },
          close: { finishedAt, endCause: 'infrastructure_failure', endCauseReason: null, recoveryDecision, reply: null },
        }));
      }
      const writes = [];
      let released = false;
      const release = authority.gate.release;
      authority.gate.release = async () => {
        await release();
        released = true;
      };
      for (const [method, names] of [
        ['renameSync', ['meta.json']],
        ['linkSync', [${JSON.stringify(SETTLEMENT_CLOSE_FILE)}, 'reply.txt']],
      ]) {
        const original = fs[method];
        fs[method] = (source, target, ...args) => {
          const name = path.basename(target);
          if (names.includes(name)) writes.push([name, liveTerminalAuthority(runDir) === authority]);
          return original(source, target, ...args);
        };
      }
      syncBuiltinESMExports();
      process.on('exit', () => fs.writeSync(1, JSON.stringify({ writes, released })));
      if (${releaseBeforeCrash}) await releaseAuthority();
    }
    installRunnerCrashBoundary(true);
    if (${releaseDuringCrash}) process.once('uncaughtException', () => { void releaseAuthority(); });
    if (${secondary}) {
      process.on('uncaughtException', (error) => {
        if (error.message === 'first crash') process.emit('uncaughtException', new Error('second crash'));
      });
    }
    throw new Error('first crash');
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', code], {
    encoding: 'utf8', input: JSON.stringify(staleCredential), timeout: 10_000,
  });
  assert.ifError(child.error);
  assert.equal(child.signal, null, child.stderr);
  return child;
}

function snapshot(runDir, names = fs.readdirSync(runDir).sort()) {
  return names.map((name) => {
    const { size, mtimeMs } = fs.statSync(path.join(runDir, name));
    return { name, size, mtimeMs };
  });
}

test('a marked worker crash publishes once with its borrowed gate and releases before exit', kernelTests, () =>
  withAttempt(async (runDir) => {
    const child = crashWorker(runDir, { secondary: true });
    assert.equal(child.status, EXIT.FAIL, child.stderr);
    assert.equal(child.stderr, '');
    assert.deepEqual(JSON.parse(child.stdout), {
      writes: [['meta.json', true], [SETTLEMENT_CLOSE_FILE, true], ['reply.txt', true]], released: true,
    });
    assert.equal(JSON.parse(read(runDir, 'meta.json')).status, 'FAIL');
    const close = parseSettlementCloseBytes(Buffer.from(read(runDir, SETTLEMENT_CLOSE_FILE), 'utf8'));
    assert.equal(close.endCause, 'infrastructure_failure');
    assert.equal(read(runDir, 'reply.txt'), `${close.reply}\n`);
    const log = read(runDir, 'stderr.log');
    assert.match(log, /run-codex crash: Error: first crash/);
    assert.match(log, /run-codex crash while handling a crash: Error: second crash/);
    for (const name of [SETTLEMENT_SEAL_FILE, SETTLEMENT_FILE]) {
      assert.equal(fs.existsSync(path.join(runDir, name)), false);
    }
    await assertGateFree(runDir);
  }));

test('a stale crash credential leaves the entire run folder intact if the diagnostic log is unwritable', kernelTests, () =>
  withOwner(async (runDir, credential) => {
    fs.mkdirSync(path.join(runDir, 'stderr.log'));
    const before = snapshot(runDir);
    const child = crashWorker(runDir, { staleCredential: { ...credential, generation: credential.generation - 1 } });
    assert.equal(child.status, EXIT.FAIL, child.stderr);
    assert.equal(child.stdout, '');
    assert.equal(child.stderr, 'run-codex: crash terminal authority denied: owner-mismatch\n');
    assert.deepEqual(snapshot(runDir), before);
    await assertGateFree(runDir);
  }));

test('a marked crash stops publishing if its borrowed authority starts releasing before it can write', kernelTests, () =>
  withAttempt(async (runDir) => {
    const child = crashWorker(runDir, { releaseDuringCrash: true });
    assert.equal(child.status, EXIT.FAIL, child.stderr);
    assert.equal(child.stderr, 'run-codex: crash terminal authority denied: authority-error\n');
    assert.deepEqual(JSON.parse(child.stdout), { writes: [], released: true });
    for (const name of ['meta.json', SETTLEMENT_CLOSE_FILE, 'reply.txt']) {
      assert.equal(fs.existsSync(path.join(runDir, name)), false);
    }
    await assertGateFree(runDir);
  }));

test('a marked crash after the verdict keeps the recorded result and does not publish a second FAIL', kernelTests, () =>
  withAttempt(async (runDir) => {
    const verdict = JSON.stringify({ status: 'OK', finished_at: at, reason: 'recorded result' });
    fs.writeFileSync(path.join(runDir, 'meta.json'), verdict, 'utf8');
    const names = ['meta.json', 'status.json'];
    const before = snapshot(runDir, names);
    const child = crashWorker(runDir);
    assert.equal(child.status, EXIT.OK, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), { writes: [['reply.txt', true]], released: true });
    assert.equal(read(runDir, 'meta.json'), verdict);
    assert.deepEqual(snapshot(runDir, names), before);
    assert.equal(fs.existsSync(path.join(runDir, SETTLEMENT_CLOSE_FILE)), false);
    await assertGateFree(runDir);
  }));

for (const releaseBeforeCrash of [false, true]) {
  const gate = releaseBeforeCrash ? 'reacquired' : 'borrowed';
  test(`a marked crash replays its own frozen close reply with a ${gate} gate`, kernelTests, () =>
    withAttempt(async (runDir) => {
      const verdict = JSON.stringify({ status: 'OK', finished_at: at, reason: 'recorded result' });
      fs.writeFileSync(path.join(runDir, 'meta.json'), verdict, 'utf8');
      const names = ['meta.json', 'status.json'];
      const before = snapshot(runDir, names);
      const child = crashWorker(runDir, { evidence: 'close', releaseBeforeCrash });
      assert.equal(child.status, EXIT.OK, child.stderr);
      assert.equal(child.stderr, '');
      assert.deepEqual(JSON.parse(child.stdout), { writes: [['reply.txt', !releaseBeforeCrash]], released: true });
      assert.equal(read(runDir, 'meta.json'), verdict);
      assert.deepEqual(snapshot(runDir, names), before);
      assert.equal(read(runDir, 'reply.txt'), `${frozenReply}\n`);
      assert.equal(JSON.parse(read(runDir, SETTLEMENT_CLOSE_FILE)).reply, frozenReply);
      assert.equal(JSON.parse(read(runDir, 'runner-crash.json')).phase, 'before_reply');
      await assertGateFree(runDir);
    }));
}

test('a marked crash with borrowed authority and a settlement intent writes only diagnostics', kernelTests, () =>
  withAttempt(async (runDir) => {
    const before = snapshot(runDir, ['status.json']);
    const child = crashWorker(runDir, { evidence: 'intent' });
    assert.equal(child.status, EXIT.FAIL, child.stderr);
    assert.equal(child.stderr, 'run-codex: crash terminal authority denied: intent-present\n');
    assert.deepEqual(JSON.parse(child.stdout), { writes: [], released: true });
    assert.deepEqual(snapshot(runDir, ['status.json']), before);
    assert.ok(fs.existsSync(path.join(runDir, SETTLEMENT_INTENT_FILE)));
    for (const name of ['meta.json', SETTLEMENT_CLOSE_FILE, 'reply.txt', 'runner-crash.json']) {
      assert.equal(fs.existsSync(path.join(runDir, name)), false);
    }
    await assertGateFree(runDir);
  }));

test('a throwing marker decision exits FAIL after diagnostics without terminal writes', () =>
  withAttempt((runDir) => {
    const before = snapshot(runDir);
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
      import { installRunnerCrashBoundary } from ${lib('run-codex')};
      import { setWorkerDir } from ${lib('runner/run-context')};
      setWorkerDir(${JSON.stringify(runDir)});
      installRunnerCrashBoundary(true, () => { throw new Error('marker read failed'); });
      throw new Error('first crash');
    `], { encoding: 'utf8', timeout: 10_000 });
    assert.ifError(child.error);
    assert.equal(child.signal, null, child.stderr);
    assert.equal(child.status, EXIT.FAIL, child.stderr);
    assert.equal(child.stdout, '');
    assert.equal(child.stderr, 'run-codex: crash terminal authority denied: marker-integrity\n');
    assert.match(read(runDir, 'stderr.log'), /run-codex crash marker check: Error: marker read failed/);
    assert.deepEqual(snapshot(runDir, fs.readdirSync(runDir).sort().filter((name) => name !== 'stderr.log')), before);
  }));
