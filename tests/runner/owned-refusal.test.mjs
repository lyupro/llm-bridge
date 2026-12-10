/** Guards OW-098 D22's authority boundary before any pre-start refusal writes. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { kernelLockStrategy } from '../../src/home/lib/kernel-lock.mjs';
import { ATTEMPT_OWNER_FILE, attemptOwnerBytes, readAttemptOwner } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { readSettlementClose } from '../../src/home/lib/meta/run-settlement-close.mjs';
import { writeFailure } from '../../src/home/lib/write-meta.mjs';
import { acquireTerminalAuthority, liveTerminalAuthority } from '../../src/home/lib/runner/attempt-authority.mjs';
import { acquireAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import {
  acceptAttemptHandoff, issueAttemptHandoff, withdrawAttemptHandoff,
} from '../../src/home/lib/runner/attempt-handoff.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { writeOwnedRefusal } from '../../src/home/lib/runner/owned-refusal.mjs';
import { closeOwnedConsoleAttempt, closeWorkerAttempt } from '../../src/home/lib/runner/run-attempt-close.mjs';
import { ownAttempt, releaseAttempt, setRun, setWorkerDir } from '../../src/home/lib/runner/run-context.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { worker } from '../../src/home/lib/runner/worker.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const otherToken = 'da23cedd-6587-4a43-9957-a7fe233ddb09';
const at = '2026-12-05T19:35:00.000Z';
const kernelTests = { skip: kernelLockStrategy() === null ? 'no kernel lock strategy on this platform' : false };
const timing = { waitMs: 120, retryMs: 10, answerTimeoutMs: 200 };
const gateOptions = { timing };
const agent = 'codex-scout';
const reason = 'fixture refusal';
const failure = { action: 'runner-fault', extraLines: ['Codex was not started; quota was not spent'], preStart: true };
const observations = {
  finishedAt: at, endCause: 'pre_start_refusal',
  recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
};

function makeAttempt(root, marker = 'marked') {
  const runDir = path.join(root, 'project', '2026-12-05_193500.rid1_fixture');
  fs.mkdirSync(runDir, { recursive: true });
  publishRunId(runDir, runId);
  const status = { state: 'running', ...(marker === 'absent' ? {} : { settlement_generation: 1 }) };
  fs.writeFileSync(path.join(runDir, 'status.json'), JSON.stringify(status), 'utf8');
  if (marker === 'marked') {
    fs.writeFileSync(path.join(runDir, RUN_REGISTRATION_FILE), runRegistrationBytes({
      version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4g5d',
      agent, registeredAt: at, requestedModel: 'test-model', requestedModelSource: 'family',
      repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
    }));
  }
  return runDir;
}

function snapshot(runDir) {
  return fs.readdirSync(runDir).sort().map((name) => {
    const file = path.join(runDir, name);
    const { size, mtimeMs } = fs.statSync(file);
    return { name, size, mtimeMs, bytes: fs.readFileSync(file) };
  });
}

function readArtifacts(runDir) {
  return Object.fromEntries(fs.readdirSync(runDir).sort().map((name) => [
    name, fs.readFileSync(path.join(runDir, name), 'utf8').replaceAll(runDir, '<run dir>'),
  ]));
}

function assertDiagnostic(stderr, expected) {
  assert.equal(stderr.mock.callCount(), 1);
  const [line] = stderr.mock.calls[0].arguments;
  assert.match(line, /^run-codex: [^\r\n]+; attempt left to its closer\n$/);
  assert.match(line, expected);
}

async function assertGateFree(runDir) {
  assert.equal(liveTerminalAuthority(runDir), null);
  const gate = await acquireAttemptGate({ runDir, runId, role: 'closer', timing });
  try {
    assert.equal(gate.gated, true);
  } finally {
    await gate.release?.();
  }
}

for (const [route, close] of [['console', closeOwnedConsoleAttempt], ['file', closeWorkerAttempt]]) {
  test(`unmarked ${route} refusal matches the legacy writes, close and output`, (t) =>
    withTempTree('owned-refusal-unmarked-', async (root) => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at) });
      const log = t.mock.method(console, 'log', () => {});
      const stderr = t.mock.method(process.stderr, 'write', () => true);
      const expectedDir = makeAttempt(path.join(root, 'expected'), 'absent');
      const actualDir = makeAttempt(path.join(root, 'actual'), 'absent');
      const select = (dir) => {
        setWorkerDir(route === 'file' ? dir : null);
        setRun(dir, agent);
        if (route === 'console') ownAttempt(dir);
      };
      t.after(() => {
        setWorkerDir(null);
        setRun(null, null);
      });

      select(expectedDir);
      const { meta, reply } = writeFailure(expectedDir, agent, reason, failure);
      assert.equal(meta.finished_at, at);
      const expectedClose = close(expectedDir, { reply, observations });
      const expectedLog = log.mock.calls.map(({ arguments: [text] }) => text.replaceAll(expectedDir, '<run dir>'));
      log.mock.resetCalls();

      select(actualDir);
      const closeSpy = t.mock.fn((dir, options) => {
        assert.deepEqual(options, { reply: reply.replaceAll(expectedDir, actualDir), observations });
        for (const name of ['meta.json', 'status.json']) {
          assert.deepEqual(fs.readFileSync(path.join(dir, name)), fs.readFileSync(path.join(expectedDir, name)));
        }
        return close(dir, options);
      });
      const closeKey = route === 'console' ? 'closeOwnedConsoleAttempt' : 'closeWorkerAttempt';
      assert.deepEqual(await writeOwnedRefusal({
        runDir: actualDir, agent, reason, failure, route, deps: { [closeKey]: closeSpy },
      }), { written: true });
      assert.equal(closeSpy.mock.callCount(), 1);
      assert.deepEqual(closeSpy.mock.calls[0].result, expectedClose);
      assert.deepEqual(readArtifacts(actualDir), readArtifacts(expectedDir));
      assert.deepEqual(log.mock.calls.map(({ arguments: [text] }) => text.replaceAll(actualDir, '<run dir>')), expectedLog);
      assert.equal(stderr.mock.callCount(), 0);
    }));
}

for (const [marker, credential, denial] of [
  ['marked', undefined, 'missing-credential'],
  ['integrity', { runId }, 'marker-integrity'],
]) {
  test(`${marker} refusal without proven authority leaves all run files untouched`, (t) =>
    withTempTree('owned-refusal-denied-', async (root) => {
      const runDir = makeAttempt(root, marker);
      ownAttempt(runDir);
      t.after(() => releaseAttempt(runDir));
      const before = snapshot(runDir);
      const stderr = t.mock.method(process.stderr, 'write', () => true);
      const log = t.mock.method(console, 'log', () => {});
      const acquire = t.mock.fn();
      assert.deepEqual(await writeOwnedRefusal({
        runDir, agent, reason, failure, route: 'console', credential, deps: { acquireTerminalAuthority: acquire },
      }), { written: false, reason: denial });
      assert.equal(acquire.mock.callCount(), 0);
      assert.equal(log.mock.callCount(), 0);
      assertDiagnostic(stderr, new RegExp(`fixture refusal \\(${denial}\\)`));
      assert.deepEqual(snapshot(runDir), before);
    }));
}

test('a spawn refusal withdraws the pending handoff and publishes under the held gate', kernelTests, (t) =>
  withTempTree('owned-refusal-withdraw-', async (root) => {
    const runDir = makeAttempt(root);
    ownAttempt(runDir);
    t.after(() => releaseAttempt(runDir));
    const issued = await issueAttemptHandoff({ runDir, runId, gateOptions });
    assert.equal(issued.issued, true);
    const before = readAttemptOwner(runDir).value;
    const log = t.mock.method(console, 'log', () => {});
    const stderr = t.mock.method(process.stderr, 'write', () => true);
    const withdraw = t.mock.fn(withdrawAttemptHandoff);
    const publish = t.mock.fn((...args) => {
      assert.ok(liveTerminalAuthority(runDir));
      const current = readAttemptOwner(runDir).value;
      assert.equal(current.handoff, null);
      assert.equal(current.generation, before.generation + 1);
      assert.deepEqual(current.owner, before.owner);
      return writeFailure(...args);
    });
    const close = t.mock.fn((dir, options) => {
      assert.equal(options.gate, liveTerminalAuthority(dir).gate);
      return closeOwnedConsoleAttempt(dir, options);
    });
    assert.deepEqual(await writeOwnedRefusal({
      runDir, agent, reason, failure, route: 'console', credential: issued.credential, withdrawHandoff: true,
      deps: { withdrawAttemptHandoff: withdraw, writeFailure: publish, closeOwnedConsoleAttempt: close },
    }), { written: true });
    assert.equal(withdraw.mock.callCount(), 1);
    assert.deepEqual(withdraw.mock.calls[0].result, {
      withdrawn: true,
      credential: { ...issued.credential, generation: before.generation + 1, handoffToken: null },
    });
    assert.equal(publish.mock.callCount(), 1);
    assert.equal(close.mock.callCount(), 1);
    assert.equal(close.mock.calls[0].result.settlement, 'settled');
    assert.equal(JSON.parse(fs.readFileSync(path.join(runDir, 'meta.json'), 'utf8')).status, 'FAIL');
    const record = readSettlementClose(runDir);
    assert.equal(record.kind, 'present');
    assert.equal(record.value.endCause, 'pre_start_refusal');
    assert.deepEqual(record.value.recoveryDecision, observations.recoveryDecision);
    assert.equal(record.value.reply, null);
    assert.equal(log.mock.callCount(), 1);
    assert.equal(stderr.mock.callCount(), 0);
    await assertGateFree(runDir);
    assert.deepEqual(await acceptAttemptHandoff({ runDir, runId, token: issued.token, gateOptions }),
      { accepted: false, reason: 'fenced', state: 'no-handoff' });
  }));

test('a stale owner credential publishes nothing and releases the gate', kernelTests, (t) =>
  withTempTree('owned-refusal-stale-', async (root) => {
    const runDir = makeAttempt(root);
    const issued = await issueAttemptHandoff({ runDir, runId, gateOptions });
    const credential = { ...issued.credential, generation: issued.generation + 1 };
    const stderr = t.mock.method(process.stderr, 'write', () => true);
    const before = snapshot(runDir);
    assert.deepEqual(await writeOwnedRefusal({ runDir, agent, reason, failure, route: 'file', credential }),
      { written: false, reason: 'owner-mismatch' });
    assertDiagnostic(stderr, /fixture refusal \(owner-mismatch\)/);
    assert.deepEqual(snapshot(runDir), before);
    await assertGateFree(runDir);
  }));

test('withdrawal fences a changed token even when the owner and generation still match', kernelTests, () =>
  withTempTree('owned-refusal-token-', async (root) => {
    const runDir = makeAttempt(root);
    const issued = await issueAttemptHandoff({ runDir, runId, gateOptions });
    const authority = await acquireTerminalAuthority({ runDir, credential: issued.credential, gateOptions });
    try {
      assert.equal(authority.authorized, true);
      const current = readAttemptOwner(runDir).value;
      // Isolate the token check from the generation check.
      fs.writeFileSync(path.join(runDir, ATTEMPT_OWNER_FILE), attemptOwnerBytes({
        ...current, handoff: { ...current.handoff, token: otherToken },
      }));
      const before = snapshot(runDir);
      assert.deepEqual(withdrawAttemptHandoff(authority), { withdrawn: false, reason: 'fenced' });
      assert.deepEqual(snapshot(runDir), before);
    } finally {
      await authority.release?.();
    }
  }));

test('a refused withdrawal stops publication and releases terminal authority', kernelTests, (t) =>
  withTempTree('owned-refusal-fenced-', async (root) => {
    const runDir = makeAttempt(root);
    const issued = await issueAttemptHandoff({ runDir, runId, gateOptions });
    const before = snapshot(runDir);
    const stderr = t.mock.method(process.stderr, 'write', () => true);
    const withdraw = t.mock.fn(() => ({ withdrawn: false, reason: 'fenced' }));
    assert.deepEqual(await writeOwnedRefusal({
      runDir, agent, reason, failure, route: 'console', credential: issued.credential, withdrawHandoff: true,
      deps: { withdrawAttemptHandoff: withdraw },
    }), { written: false, reason: 'fenced' });
    assert.equal(withdraw.mock.callCount(), 1);
    assertDiagnostic(stderr, /fixture refusal \(fenced\)/);
    assert.deepEqual(snapshot(runDir), before);
    await assertGateFree(runDir);
  }));

test('a publication error releases terminal authority before propagating', kernelTests, () =>
  withTempTree('owned-refusal-write-error-', async (root) => {
    const runDir = makeAttempt(root);
    const issued = await issueAttemptHandoff({ runDir, runId, gateOptions });
    const before = snapshot(runDir);
    const error = new Error('injected verdict write error');
    await assert.rejects(writeOwnedRefusal({
      runDir, agent, reason, failure, route: 'console', credential: issued.credential,
      deps: { writeFailure: () => { throw error; } },
    }), (caught) => caught === error);
    assert.deepEqual(snapshot(runDir), before);
    await assertGateFree(runDir);
  }));

test('the console close with the wrong gate prints the reply and blocks recording and sealing', (t) =>
  withTempTree('owned-refusal-wrong-gate-', (root) => {
    const runDir = makeAttempt(root);
    const { reply } = writeFailure(runDir, agent, reason, failure);
    ownAttempt(runDir);
    t.after(() => releaseAttempt(runDir));
    const log = t.mock.method(console, 'log', () => {});
    const stderr = t.mock.method(process.stderr, 'write', () => true);
    const before = snapshot(runDir);
    const gate = { gated: true, runDir, runId: otherToken };
    assert.deepEqual(closeOwnedConsoleAttempt(runDir, { reply, observations, gate }),
      { marker: 'marked', reply: 'console', settlement: 'blocked' });
    assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[reply]]);
    assert.equal(stderr.mock.callCount(), 1);
    assert.match(stderr.mock.calls[0].arguments[0], /record: Attempt gate refused/);
    assert.deepEqual(snapshot(runDir), before);
  }));

for (const marker of ['marked', 'absent']) {
  test(`worker claim timeout preserves the ${marker} refusal contract`, (t) =>
    withTempTree('owned-refusal-worker-', async (root) => {
      const runDir = makeAttempt(root, marker);
      fs.writeFileSync(path.join(runDir, 'worker.json'), JSON.stringify({ agent, order_id: 'OW-098' }), 'utf8');
      setWorkerDir(runDir);
      t.after(() => {
        setWorkerDir(null);
        setRun(null, null);
      });
      const before = snapshot(runDir);
      const stderr = t.mock.method(process.stderr, 'write', () => true);
      const calls = [];
      await worker(runDir, {
        admitWorker: async () => ({ admitted: false, reason: 'claim-timeout', holder: null }),
        closeWorkerAttempt(dir, options) {
          calls.push('close');
          assert.equal(dir, runDir);
          assert.equal(options.observations.endCause, 'pre_start_refusal');
          return closeWorkerAttempt(dir, options);
        },
        commitRunRecord(input) {
          calls.push('commit');
          assert.deepEqual(input, { runDir });
          assert.ok(fs.existsSync(path.join(runDir, 'reply.txt')));
        },
        exit(code) { calls.push(code); },
      });
      if (marker === 'marked') {
        assert.deepEqual(calls, [EXIT.FAIL]);
        assertDiagnostic(stderr, /run worker was not admitted: the order claim stayed busy/);
        assert.deepEqual(snapshot(runDir), before);
      } else {
        assert.deepEqual(calls, ['close', 'commit', EXIT.FAIL]);
        assert.equal(stderr.mock.callCount(), 0);
        const artifacts = readArtifacts(runDir);
        assert.equal(JSON.parse(artifacts['meta.json']).status, 'FAIL');
        assert.equal(JSON.parse(artifacts['status.json']).state, 'failed');
        assert.match(artifacts['reply.txt'], /^FAIL — run worker was not admitted: the order claim stayed busy\n/);
        assert.match(artifacts['reply.txt'], /Codex was not started; quota was not spent/);
      }
    }));
}
