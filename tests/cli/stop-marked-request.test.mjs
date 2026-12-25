/** OW-098 D24 verifies command-side request publication, waiting, and settlement without a signal. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { stop } from '../../cli/stop.mjs';
import { ATTEMPT_OWNER_FILE, attemptOwnerBytes } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import {
  readSettlementIntent, SETTLEMENT_INTENT_FILE, settlementIntentBytes,
} from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { SETTLEMENT_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { readStopRequest, stopRequestFile } from '../../src/home/lib/meta/run-stop-request.mjs';
import { OPERATOR_STOP_REASON } from '../../src/home/lib/meta/verdict.mjs';
import { markStoredProcessStartProbe } from '../../src/home/lib/process-identity.mjs';
import { tryAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { acceptAttemptHandoff, issueAttemptHandoff } from '../../src/home/lib/runner/attempt-handoff.mjs';
import { resolveProjectRunsDir } from '../../src/home/lib/runner/project-dir.mjs';
import { newRunId, publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { applySettlementIntent } from '../../src/home/lib/runner/settlement-intent-apply.mjs';
import { publishSettlementIntent } from '../../src/home/lib/runner/settlement-intent.mjs';
import { createStopObservation } from '../../src/home/lib/runner/stop-record.mjs';
import { acceptStopRequest } from '../../src/home/lib/runner/stop-request.mjs';
import { buildAcceptedStopIntent } from '../../src/home/lib/runner/worker-accepted-stop.mjs';
import { NO_RECOVERY } from '../../src/home/lib/runner/worker-terminal.mjs';
import { withTempTree } from '../temp-tree.mjs';

const startedAt = '2026-12-05T19:35:00.000Z';
const finishedAt = '2026-12-05T19:35:01.000Z';
const noAnswer = {
  exitCode: 1,
  output: 'Stop requested; the worker has not answered yet. Wait with attach, or repeat stop.',
};
const observedExit = {
  exitCode: 0,
  output: 'Worker observed child exit; descendant termination unverified. Recorded FAIL verdict.',
};
const write = (dir, name, data) => fs.writeFileSync(path.join(dir, name), data, 'utf8');
const writeJson = (dir, name, value) => write(dir, name, JSON.stringify(value));

function withRun(t, work, { marked = true } = {}) {
  return withTempTree('stop-marked-request-', async (root) => {
    const project = path.join(root, 'project');
    const runsRoot = path.join(root, 'runs');
    fs.mkdirSync(project);
    const { dir: projectRuns } = resolveProjectRunsDir(runsRoot, project);
    const runDir = path.join(projectRuns, marked ? '2026-12-05_193500.rid1_stop' : '2026-12-05_193500_stop');
    fs.mkdirSync(runDir, { recursive: true });
    const status = {
      state: 'running', pid: 987, agent: 'codex-build', repo: project, started_at: startedAt,
      ...(marked && { settlement_generation: 1 }),
    };
    writeJson(runDir, 'status.json', status);
    const runId = newRunId();
    let credential;
    if (marked) {
      publishRunId(runDir, runId);
      write(runDir, RUN_REGISTRATION_FILE, runRegistrationBytes({
        version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4g7g', agent: 'codex-build',
        registeredAt: startedAt, requestedModel: 'test-model', requestedModelSource: 'family',
        repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
      }));
      const handoff = await issueAttemptHandoff({ runDir, runId });
      assert.equal(handoff.issued, true);
      const admission = await acceptAttemptHandoff({ runDir, runId, token: handoff.token });
      assert.equal(admission.accepted, true);
      credential = admission.credential;
    }

    let identity = 'alive';
    const kill = t.mock.fn((pid, signal) => {
      assert.equal(pid, credential.pid);
      assert.equal(signal, 0, 'only a signal-0 identity probe is permitted');
      if (identity === 'dead') throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    });
    // A real process API call would bypass the injected identity probe.
    const signal = t.mock.method(process, 'kill', () => assert.fail('stop must not call process.kill'));
    const onRequested = t.mock.fn();
    const stopRun = (options = {}) => stop({
      run: path.basename(runDir), cwd: project, runsRootPath: runsRoot,
      markedOptions: {
        identityOptions: { kill, probe: () => credential.processStartedAt },
        waitMs: 0, pollMs: 5, onRequested, ...options,
      },
    });
    try {
      return await work({
        runDir, runId, credential, status, stopRun, kill, onRequested,
        setIdentity(value) {
          identity = value;
        },
      });
    } finally {
      assert.equal(signal.mock.callCount(), 0);
      for (const { arguments: args } of kill.mock.calls) assert.deepEqual(args, [credential.pid, 0]);
    }
  });
}

function requestOf({ runDir, credential }) {
  const request = readStopRequest(runDir, credential.generation);
  assert.equal(request.kind, 'present');
  return request.value;
}

function acceptedIntent(credential, requestId, acceptedAt, observedAt = finishedAt) {
  return buildAcceptedStopIntent({
    credential,
    operatorStop: {
      requestId, acceptedAt, kill: { method: 'signal', status: null, error: null },
      childExit: { code: null, signal: 'SIGKILL', observedAt },
    },
    stopFields: { tree_stop: { state: 'unverified' } },
    verdict: {
      meta: { status: 'FAIL', reason: OPERATOR_STOP_REASON, finished_at: observedAt },
      reply: 'FAIL — operator stop',
    },
    recoveryDecision: NO_RECOVERY,
  });
}

test('an unanswered stop publishes once and a repeated stop reports the first request ID', (t) =>
  withRun(t, async (fixture) => {
    const { runDir, stopRun, credential, kill, onRequested } = fixture;
    assert.deepEqual(await stopRun({ waitMs: 20, now: () => new Date(startedAt) }), noAnswer);
    const first = requestOf(fixture);
    assert.equal(first.requestedAt, startedAt);
    assert.equal(first.runId, credential.runId);
    const file = path.join(runDir, stopRequestFile(credential.generation));
    const bytes = fs.readFileSync(file);
    assert.deepEqual(await stopRun({ now: () => new Date(finishedAt) }), noAnswer);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.deepEqual(fs.readdirSync(runDir).filter((entry) => entry.startsWith('stop-request.')), [path.basename(file)]);
    const notice = `Stop requested for run ${runDir} (request ${first.requestId}).`;
    assert.deepEqual(onRequested.mock.calls.map(({ arguments: args }) => args), [[notice], [notice]]);
    assert.ok(kill.mock.callCount() >= 2);
    assert.equal(fs.existsSync(path.join(runDir, 'meta.json')), false);
  }));

test('a worker can take the gate and settle the accepted request while stop waits', (t) =>
  withRun(t, async (fixture) => {
    const { runDir, runId, credential, stopRun } = fixture;
    let worker;
    let time = 0;
    const result = await stopRun({
      waitMs: 1_000,
      monotonicNow: () => time,
      async waitForPoll(ms) {
        assert.equal(time, 0, 'settled worker reply must be observed on the next poll');
        time += ms;
        await worker;
      },
      onRequested(output) {
        assert.equal(output, `Stop requested for run ${runDir} (request ${requestOf(fixture).requestId}).`);
        worker = (async () => {
          const gate = await tryAttemptGate({ runDir, runId, role: 'worker' });
          assert.equal(gate.gated, true, 'the request path has already released its gate');
          try {
            const acceptance = acceptStopRequest(runDir, gate, {
              credential, observation: createStopObservation(), isChildActive: () => true,
            });
            assert.equal(acceptance.accepted, true);
            const { requestId, acceptedAt } = acceptance;
            const intent = acceptedIntent(credential, requestId, acceptedAt, new Date().toISOString());
            assert.equal(publishSettlementIntent(runDir, gate, intent).outcome, 'published');
            applySettlementIntent(runDir, gate, intent);
          } finally {
            await gate.release();
          }
        })();
      },
    });
    await worker;
    assert.deepEqual(result, observedExit);
    assert.ok(fs.existsSync(path.join(runDir, SETTLEMENT_FILE)));
    assert.deepEqual(await stopRun(), observedExit);
  }));

for (const identity of ['dead', 'foreign']) {
  test(`an owner that becomes ${identity} after publication is closed as owner_gone`, (t) =>
    withRun(t, async ({ runDir, runId, credential, stopRun, setIdentity }) => {
      const slot = process[Symbol.for('llm-bridge.process-start-listing')];
      const original = { ...slot };
      if (identity === 'foreign') {
        // The sealed sample contains a later start than the current owner's record.
        Object.assign(slot, { phase: 'spent', read: markStoredProcessStartProbe(() => credential.processStartedAt) });
        t.after(() => Object.assign(slot, original));
      }
      assert.deepEqual(await stopRun({
        waitMs: 1_000, monotonicNow: () => 0,
        waitForPoll: () => assert.fail('proven departure should settle on the first poll'),
        onRequested() {
          if (identity === 'dead') {
            setIdentity('dead');
          } else {
            write(runDir, ATTEMPT_OWNER_FILE, attemptOwnerBytes({
              version: 1, runId, generation: credential.generation + 1, updatedAt: finishedAt, handoff: null,
              owner: { role: 'worker', pid: credential.pid, processStartedAt: credential.processStartedAt - 5_000 },
            }));
          }
        },
      }), {
        exitCode: 0,
        output: `Stopped run ${runDir}: its owner had already exited; recorded FAIL verdict.`,
      });
      const { proof } = readSettlementIntent(runDir).value;
      assert.equal(proof.kind, 'owner_gone');
      assert.equal(proof.identity, identity);
    }));
}

test('a verdict without close facts appearing during the worker wait is reported as incomplete', (t) =>
  withRun(t, async ({ runDir, status, stopRun }) => {
    assert.deepEqual(await stopRun({
      waitMs: 1_000, monotonicNow: () => 0,
      waitForPoll: () => assert.fail('an incomplete verdict should be reported on the first poll'),
      onRequested() {
        writeJson(runDir, 'meta.json', { status: 'OK' });
        writeJson(runDir, 'status.json', { ...status, state: 'finished' });
      },
    }), {
      exitCode: 1,
      output: `Run ${runDir} has a verdict (OK) but no close facts; its settlement cannot be completed and nothing was changed.`,
    });
  }));

for (const version of [1, 2]) {
  test(`a terminal status with a pending v${version} intent is replayed before answering`, (t) =>
    withRun(t, async ({ runDir, runId, credential, status, stopRun, kill, onRequested, setIdentity }) => {
      const intent = version === 2 ? acceptedIntent(credential, newRunId(), startedAt) : {
        version, runId, ownerGeneration: credential.generation + 1,
        proof: {
          kind: 'owner_gone', identity: 'dead', ownerRole: 'worker',
          ownerGeneration: credential.generation, ownerPid: credential.pid,
        },
        verdict: { status: 'FAIL', finished_at: finishedAt },
        statusPatch: { state: 'failed', status: 'FAIL', finished_at: finishedAt },
        close: {
          finishedAt, endCause: 'infrastructure_failure', endCauseReason: null,
          recoveryDecision: NO_RECOVERY, reply: 'FAIL — recorded close',
        },
      };
      if (version === 1) write(runDir, ATTEMPT_OWNER_FILE, attemptOwnerBytes({
        version: 1, runId, generation: intent.ownerGeneration, updatedAt: finishedAt, handoff: null,
        owner: { role: 'closer', pid: credential.pid, processStartedAt: credential.processStartedAt },
      }));
      setIdentity('dead');
      write(runDir, SETTLEMENT_INTENT_FILE, settlementIntentBytes(intent));
      writeJson(runDir, 'meta.json', intent.verdict);
      writeJson(runDir, 'status.json', { ...status, ...intent.statusPatch });

      assert.deepEqual(await stopRun(), version === 2 ? observedExit : {
        exitCode: 0,
        output: `Stopped run ${runDir}: its owner had already exited; completed the recorded close FAIL verdict.`,
      });
      assert.equal(kill.mock.callCount(), 1);
      assert.equal(onRequested.mock.callCount(), 0);
      assert.ok(fs.existsSync(path.join(runDir, SETTLEMENT_FILE)));
      assert.equal(fs.readFileSync(path.join(runDir, 'reply.txt'), 'utf8'), `${intent.close.reply}\n`);
    }));
}

test('an unmarked run keeps its verdict output and emits no request notice', (t) =>
  withRun(t, async ({ runDir, stopRun, onRequested }) => {
    writeJson(runDir, 'meta.json', { status: 'FAIL' });
    assert.deepEqual(await stopRun(), {
      exitCode: 0,
      output: `Run ${runDir} already has a verdict (FAIL); no changes made.`,
    });
    assert.equal(onRequested.mock.callCount(), 0);
  }, { marked: false }));
