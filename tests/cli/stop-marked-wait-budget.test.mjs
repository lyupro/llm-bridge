/** OW-149 D5 makes the marked stop wait a process-start boundary. */
import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { stop } from '../../cli/stop.mjs';
import { ATTEMPT_OWNER_FILE, attemptOwnerBytes } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_INTENT_FILE, readSettlementIntent } from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { SETTLEMENT_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { readStopRequest } from '../../src/home/lib/meta/run-stop-request.mjs';
import { markStoredProcessStartProbe } from '../../src/home/lib/process-identity.mjs';
import { tryAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { acceptAttemptHandoff, issueAttemptHandoff } from '../../src/home/lib/runner/attempt-handoff.mjs';
import { worktreeSnapshot } from '../../src/home/lib/runner/git-state.mjs';
import { resolveProjectRunsDir } from '../../src/home/lib/runner/project-dir.mjs';
import { newRunId, publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { collectRunSettlementFacts } from '../../src/home/lib/runner/run-settlement-facts.mjs';
import { sealRunSettlement, settleRun } from '../../src/home/lib/runner/run-settlement-seal.mjs';
import { applySettlementIntent } from '../../src/home/lib/runner/settlement-intent-apply.mjs';
import { publishSettlementIntent } from '../../src/home/lib/runner/settlement-intent.mjs';
import { acceptStopRequest } from '../../src/home/lib/runner/stop-request.mjs';
import { createStopObservation } from '../../src/home/lib/runner/stop-record.mjs';
import { buildAcceptedStopIntent } from '../../src/home/lib/runner/worker-accepted-stop.mjs';
import { NO_RECOVERY } from '../../src/home/lib/runner/worker-terminal.mjs';
import { withTempTree } from '../temp-tree.mjs';

const startedAt = '2026-12-05T19:35:00.000Z';
const finishedAt = '2026-12-05T19:35:01.000Z';
const pid = 12345;
const processStartedAt = Date.parse(startedAt);
const deadline = 90_000;
const startCommand = process.platform === 'win32' ? 'powershell.exe' : 'ps';
const noAnswer = {
  exitCode: 1,
  output: 'Stop requested; the worker has not answered yet. Wait with attach, or repeat stop.',
};
const observedExit = {
  exitCode: 0,
  output: 'Worker observed child exit; descendant termination unverified. Recorded FAIL verdict.',
};
const write = (dir, name, bytes) => fs.writeFileSync(path.join(dir, name), bytes, 'utf8');
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');
const writeJson = (dir, name, value) => write(dir, name, JSON.stringify(value));

function spyOnProcessStarts(t) {
  const starts = [];
  const mocks = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'].map((method) =>
    t.mock.method(childProcess, method, (command) => {
      starts.push([method, command]);
      if (method === 'spawnSync' && command === startCommand) return { status: 0, stdout: startedAt };
      return { status: 1 };
    }));
  syncBuiltinESMExports();
  t.after(() => {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
  });
  return starts;
}

function withStop(t, phase, work, listedStart = processStartedAt) {
  return withTempTree('stop-wait-budget-', async (root) => {
    const project = path.join(root, 'project');
    const runsRoot = path.join(root, 'runs');
    const run = '2026-12-05_193500.rid1_stop';
    fs.mkdirSync(project);
    const runDir = path.join(resolveProjectRunsDir(runsRoot, project).dir, run);
    fs.mkdirSync(runDir);
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: project }).status, 0);
    write(runDir, 'state-before.txt', worktreeSnapshot(project));
    write(project, 'left-behind.txt', 'evidence\n');

    const runId = newRunId();
    const registration = {
      version: 1, runId, settlementGeneration: 1, orderId: 'OW-149', phase: 'build', agent: 'codex-build',
      registeredAt: startedAt, requestedModel: 'test-model', requestedModelSource: 'family',
      repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
    };
    const status = { state: 'running', agent: registration.agent, repo: project, settlement_generation: 1 };
    writeJson(runDir, 'status.json', status);
    publishRunId(runDir, runId);
    write(runDir, RUN_REGISTRATION_FILE, runRegistrationBytes(registration));
    const handoff = await issueAttemptHandoff({ runDir, runId });
    assert.equal(handoff.issued, true);
    const admission = await acceptAttemptHandoff({ runDir, runId, token: handoff.token, pid, processStartedAt });
    assert.equal(admission.accepted, true);

    const slot = process[Symbol.for('llm-bridge.process-start-listing')];
    const savedSlot = { ...slot };
    Object.assign(slot, { phase, read: phase === 'spent'
      ? markStoredProcessStartProbe((target) => target === pid ? listedStart : null)
      : null });
    t.after(() => Object.assign(slot, savedSlot));

    const starts = spyOnProcessStarts(t);
    const beforeWait = [['spawnSync', startCommand]];
    let time = 0;
    let waiting = false;
    let attempts = 0;
    let lastAttemptTime;
    const stopRun = async ({ onTick, onGate, kill = (target) => assert.equal(target, pid) } = {}) => {
      const identityOptions = {
        kill(target, signal) {
          assert.equal(signal, 0);
          kill(target);
        },
        ...(phase === 'spent'
          ? { commandRunner: (command, args) => spawnSync(command, args) }
          : { probe: () => Date.parse(spawnSync(startCommand).stdout) }),
      };
      const answer = await stop({
        run: runDir, cwd: project, runsRootPath: runsRoot,
        markedOptions: {
          identityOptions, now: () => new Date(finishedAt), monotonicNow: () => time,
          gateOptions: {
            createServer(...args) {
              // The listener without a connection handler is the gate's exclusivity self-check.
              if (waiting && typeof args[0] === 'function') {
                assert.notEqual(time, lastAttemptTime, 'one gate attempt per eligible poll');
                lastAttemptTime = time;
                attempts += 1;
                onGate?.(attempts);
              }
              return createServer(...args);
            },
          },
          onRequested() {
            assert.deepEqual(starts, beforeWait, 'the live owner check must only start the identity lookup');
            assert.equal(slot.phase, 'sealed');
            waiting = true;
          },
          async waitForPoll(ms) {
            assert.equal(ms, 1_000);
            time += ms;
            assert.ok(time <= deadline, 'stop must finish within its 90-second deadline');
            await onTick?.(time);
          },
        },
      });
      assert.equal(waiting, true);
      assert.deepEqual(starts.slice(beforeWait.length), [], 'zero child process starts during stop wait');
      return answer;
    };
    await work({
      runDir, runId, registration, status, credential: admission.credential, stopRun,
      getTime: () => time, gateAttempts: () => attempts,
    });
  });
}

async function workerIntent({ runDir, runId, credential }, settle) {
  const gate = await tryAttemptGate({ runDir, runId, role: 'worker' });
  assert.equal(gate.gated, true, 'the stop request must release its gate before waiting');
  let hold = false;
  try {
    const acceptance = acceptStopRequest(runDir, gate, {
      credential, observation: createStopObservation(), isChildActive: () => true,
    });
    assert.equal(acceptance.accepted, true);
    const intent = buildAcceptedStopIntent({
      credential,
      operatorStop: {
        requestId: acceptance.requestId, acceptedAt: acceptance.acceptedAt,
        kill: { method: 'signal', status: null, error: null },
        childExit: { code: null, signal: 'SIGKILL', observedAt: acceptance.acceptedAt },
      },
      stopFields: { tree_stop: { state: 'unverified' } },
      verdict: {
        meta: { status: 'FAIL', reason: 'Saved worker reason', finished_at: acceptance.acceptedAt },
        reply: 'FAIL — saved worker reply',
      },
      recoveryDecision: NO_RECOVERY,
    });
    assert.equal(publishSettlementIntent(runDir, gate, intent).outcome, 'published');
    if (settle) applySettlementIntent(runDir, gate, intent);
    else {
      hold = true;
      return gate;
    }
  } finally {
    if (!hold) await gate.release();
  }
}

test('repair during the wait replays the saved intent, verdict, and reply verbatim', (t) =>
  withStop(t, 'spent', async (fixture) => {
    const { runDir, stopRun, getTime } = fixture;
    let bytes;
    assert.deepEqual(await stopRun({
      async onTick(time) {
        assert.equal(time, 1_000);
        const gate = await workerIntent(fixture, false);
        try {
          bytes = read(runDir, SETTLEMENT_INTENT_FILE);
        } finally {
          await gate.release();
        }
      },
      kill(target) {
        assert.equal(target, pid);
        if (getTime() > 0) throw Object.assign(new Error('writer has exited'), { code: 'ESRCH' });
      },
    }), observedExit);
    assert.equal(read(runDir, SETTLEMENT_INTENT_FILE), bytes);
    assert.deepEqual(JSON.parse(read(runDir, 'meta.json')), JSON.parse(bytes).verdict);
    assert.equal(read(runDir, 'reply.txt'), 'FAIL — saved worker reply\n');
    assert.ok(fs.existsSync(path.join(runDir, SETTLEMENT_FILE)));
  }));

for (const phase of ['unused', 'spent']) {
  test(`an answering worker needs no child processes after sealing the ${phase} listing`, (t) =>
    withStop(t, phase, async (fixture) => {
      const { runDir, stopRun, gateAttempts } = fixture;
      assert.deepEqual(await stopRun({ onTick: () => workerIntent(fixture, true) }), observedExit);
      assert.equal(gateAttempts(), 0);
      assert.equal(read(runDir, 'reply.txt'), 'FAIL — saved worker reply\n');
    }));

  test(`a close stays pending through the deadline with the ${phase} listing`, (t) =>
    withStop(t, phase, async (fixture) => {
      const { runDir, credential, stopRun, getTime, gateAttempts } = fixture;
      let held;
      let bytes;
      try {
        assert.deepEqual(await stopRun({
          onTick: async (time) => {
            if (time === 1_000) {
              held = await workerIntent(fixture, false);
              bytes = read(runDir, SETTLEMENT_INTENT_FILE);
            }
            if (time === 2_000) {
              await held.release();
              held = undefined;
            }
          },
        }), noAnswer);
      } finally {
        await held?.release();
      }
      assert.equal(getTime(), deadline);
      assert.equal(gateAttempts(), 90, 'one gate attempt per eligible inspection, including the final pending close');
      assert.equal(readStopRequest(runDir, credential.generation).kind, 'present');
      assert.equal(read(runDir, SETTLEMENT_INTENT_FILE), bytes);
      assert.equal(fs.existsSync(path.join(runDir, 'meta.json')), false);
    }));

  test(`signal 0 settles a worker departure with the ${phase} listing`, (t) =>
    withStop(t, phase, async ({ runDir, stopRun, getTime, gateAttempts }) => {
      assert.deepEqual(await stopRun({
        kill(target) {
          assert.equal(target, pid);
          if (getTime() === 1_000) throw Object.assign(new Error('worker has exited'), { code: 'ESRCH' });
        },
      }), {
        exitCode: 0,
        output: `Stopped run ${runDir}: its owner had already exited; recorded FAIL verdict.`,
      });
      assert.equal(gateAttempts(), 1);
      const { proof, verdict } = readSettlementIntent(runDir).value;
      assert.equal(proof.kind, 'owner_gone');
      assert.equal(proof.identity, 'dead');
      assert.equal(verdict.status, 'FAIL');
      assert.match(JSON.parse(read(runDir, 'meta.json')).reason, /no file list is available/);
      assert.match(read(runDir, 'reply.txt'), /no file list is available/);
      assert.ok(fs.existsSync(path.join(runDir, SETTLEMENT_FILE)));
    }));
}

test('a stale earlier listing cannot prove the occupied PID foreign', (t) =>
  withStop(t, 'spent', async ({ runDir, stopRun, gateAttempts, getTime }) => {
    assert.deepEqual(await stopRun(), noAnswer);
    assert.equal(getTime(), deadline);
    assert.equal(gateAttempts(), 0);
    assert.equal(fs.existsSync(path.join(runDir, 'meta.json')), false);
  }, processStartedAt - 5_000));

test('the gated close rechecks the owner when a different PID takes over after the poll', (t) =>
  withStop(t, 'unused', async ({ runDir, runId, credential, stopRun, getTime, gateAttempts }) => {
    assert.deepEqual(await stopRun({
      kill(target) {
        assert.ok(target === pid || target === pid + 1);
        if (target === pid && getTime() > 0) throw Object.assign(new Error('old worker exited'), { code: 'ESRCH' });
      },
      onGate(attempt) {
        assert.equal(attempt, 1);
        write(runDir, ATTEMPT_OWNER_FILE, attemptOwnerBytes({
          version: 1, runId, generation: credential.generation + 1, updatedAt: finishedAt, handoff: null,
          owner: { role: 'worker', pid: pid + 1, processStartedAt },
        }));
      },
    }), noAnswer);
    assert.equal(getTime(), deadline);
    assert.equal(gateAttempts(), 1);
    assert.equal(fs.existsSync(path.join(runDir, 'meta.json')), false);
  }));

test('a verdict during the wait names its running continuation, which no earlier poll reads', (t) =>
  withStop(t, 'unused', async ({ runDir, registration, status, stopRun }) => {
    const child = '2026-12-05_193501.rid1_child';
    const childDir = path.join(path.dirname(runDir), child);
    const childRunId = newRunId();
    const parent = path.basename(runDir);
    fs.mkdirSync(childDir);
    publishRunId(childDir, childRunId);
    writeJson(childDir, 'status.json', {
      ...status, resumed_from: parent, recovery: { automatic: true, attempt: 2, parent },
    });
    const childReads = [];
    for (const method of ['statSync', 'lstatSync', 'readFileSync']) {
      const original = fs[method];
      t.mock.method(fs, method, (file, ...args) => {
        if (file === childDir || String(file).startsWith(childDir + path.sep)) childReads.push(file);
        return original(file, ...args);
      });
    }
    const expected = {
      exitCode: 0,
      output: `Run ${runDir} already has a verdict (FAIL); no changes made. It was continued automatically in ${childDir} (state: running); to stop that run, use llm-bridge stop ${child}.`,
    };
    assert.deepEqual(await stopRun({
      onTick() {
        assert.deepEqual(childReads, []);
        writeJson(runDir, 'meta.json', { status: 'FAIL', finished_at: finishedAt });
        writeJson(runDir, 'status.json', {
          ...status, state: 'failed',
          recovery: { automatic: true, child, child_run_id: childRunId, reserved_at: finishedAt },
        });
        sealRunSettlement(runDir, collectRunSettlementFacts(runDir, {
          registration, finishedAt, endCause: 'infrastructure_failure',
          recoveryDecision: { disposition: 'reserved', childRunId, reason: null },
        }));
        assert.equal(settleRun(runDir).outcome, 'published');
      },
    }), expected);
    assert.deepEqual(await stop({ run: runDir }), expected);
  }));
