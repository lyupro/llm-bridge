/** Exercises OW-098 D24 worker settlement against the real attempt gate and run records. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_CLOSE_FILE } from '../../src/home/lib/meta/run-settlement-close.mjs';
import { readSettlementIntent, SETTLEMENT_INTENT_FILE } from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { writeStatus } from '../../src/home/lib/meta/run-state.mjs';
import { composeVerdict } from '../../src/home/lib/meta/verdict-publication.mjs';
import { OPERATOR_STOP_REASON } from '../../src/home/lib/meta/verdict.mjs';
import { acquireTerminalAuthority, liveTerminalAuthority } from '../../src/home/lib/runner/attempt-authority.mjs';
import { acquireAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { acceptAttemptHandoff, issueAttemptHandoff } from '../../src/home/lib/runner/attempt-handoff.mjs';
import { closeWorkerAttempt } from '../../src/home/lib/runner/run-attempt-close.mjs';
import { setWorkerDir } from '../../src/home/lib/runner/run-context.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { applySettlementIntent } from '../../src/home/lib/runner/settlement-intent-apply.mjs';
import { publishSettlementIntent } from '../../src/home/lib/runner/settlement-intent.mjs';
import { buildStopRecord } from '../../src/home/lib/runner/stop-record.mjs';
import { validateOperatorStop } from '../../src/home/lib/runner/worker-accepted-stop.mjs';
import { finishWorkerPass, NO_RECOVERY } from '../../src/home/lib/runner/worker-terminal.mjs';
import { AGENTS, prepareVerdict, publishVerdict } from '../../src/home/lib/write-meta.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const acceptedAt = '2026-12-05T19:35:00.000Z';
const finishedAt = '2026-12-05T19:35:00.100Z';
const operatorStop = {
  requestId: 'da23cedd-6587-4a43-9957-a7fe233ddb09', acceptedAt,
  kill: { method: 'taskkill', status: 0, error: null },
  childExit: { code: null, signal: 'SIGTERM', observedAt: '2026-12-05T19:35:00.017Z' },
};
const recoveryPolicy = { enabled: true, brake: { value: 'on' }, budget_ms: 1102000, watchdog: { arming: 'on' } };
const terminalFiles = ['meta.json', 'status.json', 'report.md', SETTLEMENT_CLOSE_FILE, 'reply.txt',
  SETTLEMENT_SEAL_FILE, SETTLEMENT_FILE];
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');
const json = (dir, name) => JSON.parse(read(dir, name));
const exists = (dir, name) => fs.existsSync(path.join(dir, name));
const write = (dir, name, text) => fs.writeFileSync(path.join(dir, name), text, 'utf8');
const writeJson = (dir, name, value) => write(dir, name, `${JSON.stringify(value)}\n`);
const snapshot = (dir) => Object.fromEntries(fs.readdirSync(dir).map((name) => [name, read(dir, name)]));
const recordedArtifacts = (dir, files = terminalFiles) => Object.fromEntries(files.map((name) => [name,
  read(dir, name).replaceAll(JSON.stringify(dir).slice(1, -1), '<runDir>').replaceAll(dir, '<runDir>')]));

// Reuse the gate suite's parent run shape, registration, and real launcher-to-worker handoff.
function withWorkerFixture(work, { marked = true, trigger = 'operator-request', agent = 'codex-scout' } = {}) {
  return withTempTree('worker-terminal-operator-stop-', async (root) => {
    const runDir = path.join(root, 'project', marked ? '2026-12-05_193500.rid1_parent' : '2026-12-05_193500_parent');
    const cfg = { agent, repo: root, is_git_repo: false, args: ['exec'], budget_minutes: 1, order_id: 'OW-098',
      silence_policy: { threshold_ms: 1200000 }, recovery_policy: recoveryPolicy };
    const status = { state: 'running', repo: 'fixture-repository', started_at: acceptedAt };
    fs.mkdirSync(runDir, { recursive: true });
    writeJson(runDir, 'worker.json', cfg);
    writeStatus(runDir, status);
    write(runDir, 'task.md', 'fixture task\n');
    writeJson(runDir, AGENTS[agent].result, { answer: 'fixture answer', summary: 'fixture summary',
      outcome: 'done', report_markdown: 'parent report' });

    let credential;
    if (marked) {
      publishRunId(runDir, runId);
      status.settlement_generation = 1;
      writeStatus(runDir, status);
      write(runDir, RUN_REGISTRATION_FILE, runRegistrationBytes({
        version: 1, runId, settlementGeneration: 1, orderId: cfg.order_id, phase: '7.4g7f3',
        agent, registeredAt: acceptedAt, requestedModel: 'test-model', requestedModelSource: 'family',
        repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
      }).toString('utf8'));
      const handoff = await issueAttemptHandoff({ runDir, runId });
      assert.equal(handoff.issued, true);
      const admission = await acceptAttemptHandoff({ runDir, runId, token: handoff.token });
      assert.equal(admission.accepted, true);
      credential = admission.credential;
    }
    const run = { exit: 0, elapsedMs: 17, stdioDrained: true, stoppedOnDeadline: trigger === 'deadline',
      stop: { trigger, stopped_at: acceptedAt, tree_stop: { state: 'stopped' } }, operatorStop };
    const calls = [];
    const writeReport = (dir) => {
      calls.push('report');
      write(dir, 'report.md', 'parent report\n');
    };
    const deps = {
      async prepareVerdict(...args) {
        calls.push('prepare');
        assert.equal(liveTerminalAuthority(runDir), null);
        return prepareVerdict(...args);
      },
      async acquireTerminalAuthority(input) {
        calls.push('acquire');
        const authority = await acquireTerminalAuthority(input);
        assert.equal(authority.authorized, true);
        return { ...authority, async release() {
          await authority.release();
          calls.push('release');
        } };
      },
      publishSettlementIntent(...args) {
        calls.push('intent');
        return publishSettlementIntent(...args);
      },
      applySettlementIntent(...args) {
        calls.push('apply');
        return applySettlementIntent(...args);
      },
      publishVerdict(...args) {
        calls.push('publish');
        return publishVerdict(...args);
      },
      closeWorkerAttempt(...args) {
        calls.push('close');
        assert.equal(closeWorkerAttempt(...args).settlement, 'settled');
      },
      reserveRecoveryChild() {
        calls.push('reserve');
        assert.fail('this fixture cannot reserve a recovery child');
      },
      commitRunRecord(input) {
        assert.deepEqual(input, { runDir });
        assert.equal(liveTerminalAuthority(runDir), null);
        assert.ok(exists(runDir, 'reply.txt'));
        calls.push('commit');
      },
    };
    setWorkerDir(runDir);
    try {
      const execute = () => finishWorkerPass({ runDir, cfg, run, credential, allowRecovery: true, writeReport }, deps);
      return await work({ runDir, cfg, status, run, credential, calls, deps, execute, writeReport });
    } finally {
      setWorkerDir(null);
    }
  });
}

function assertSettled(dir, intent, initialStatus) {
  assert.deepEqual(json(dir, 'meta.json'), intent.verdict);
  assert.deepEqual(json(dir, 'status.json'), { ...initialStatus, ...intent.statusPatch });
  assert.deepEqual(json(dir, SETTLEMENT_CLOSE_FILE), { version: 1, runId, ...intent.close });
  assert.equal(read(dir, 'reply.txt'), `${intent.close.reply}\n`);
  assert.equal(read(dir, SETTLEMENT_FILE), read(dir, SETTLEMENT_SEAL_FILE));
  const seal = json(dir, SETTLEMENT_SEAL_FILE);
  assert.equal(seal.runId, runId);
  assert.equal(seal.outcome, intent.verdict.status);
  for (const key of ['finishedAt', 'endCause', 'endCauseReason', 'recoveryDecision']) {
    assert.deepEqual(seal[key], intent.close[key], key);
  }
  assert.deepEqual(seal.artifacts.report, { path: 'report.md', reason: null,
    sha256: createHash('sha256').update('parent report\n', 'utf8').digest('hex') });
}

test('the accepted build stop freezes its complete verdict and reply before the first terminal write', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(finishedAt) });
  return withWorkerFixture(async ({ runDir, status, credential, deps, calls, execute }) => {
    const before = snapshot(runDir);
    const acquire = deps.acquireTerminalAuthority;
    deps.acquireTerminalAuthority = (input) => {
      assert.deepEqual(snapshot(runDir), before);
      t.mock.timers.setTime(Date.parse(finishedAt) + 1);
      return acquire(input);
    };
    const publishIntent = deps.publishSettlementIntent;
    deps.publishSettlementIntent = (...args) => {
      assert.deepEqual(snapshot(runDir), before);
      return publishIntent(...args);
    };
    const apply = deps.applySettlementIntent;
    deps.applySettlementIntent = (...args) => {
      const { [SETTLEMENT_INTENT_FILE]: intentBytes, ...beforeApply } = snapshot(runDir);
      assert.ok(intentBytes);
      assert.deepEqual(JSON.parse(beforeApply['status.json']), status);
      assert.equal(beforeApply['report.md'], 'parent report\n');
      assert.equal(beforeApply['meta.json'], undefined);
      assert.ok(Object.hasOwn(beforeApply, 'state-after.txt'));
      return apply(...args);
    };

    assert.equal(validateOperatorStop(operatorStop), true);
    const result = await execute();
    assert.deepEqual(calls, ['prepare', 'acquire', 'intent', 'report', 'apply', 'release', 'commit']);
    const intent = json(runDir, SETTLEMENT_INTENT_FILE);
    assert.deepEqual(result, { meta: intent.verdict, child: null });
    assert.equal(intent.version, 2);
    assert.equal(intent.runId, runId);
    assert.equal(intent.ownerGeneration, credential.generation);
    assert.deepEqual(intent.proof, { kind: 'owner_stop_observed', ...operatorStop, ownerRole: 'worker',
      ownerPid: credential.pid, ownerProcessStartedAt: credential.processStartedAt, ownerGeneration: credential.generation });
    assert.equal(intent.verdict.reason, OPERATOR_STOP_REASON);
    assert.equal(intent.verdict.result_ok, true);
    assert.deepEqual(intent.verdict.recovery_policy, recoveryPolicy);
    assert.equal(intent.verdict.continuation_eligibility.automatic.allowed, false);
    assert.ok(intent.verdict.continuation_eligibility.automatic.blocking_reasons.includes('operator-stop-accepted'));
    assert.deepEqual(intent.statusPatch, { state: 'failed', status: 'FAIL', finished_at: finishedAt,
      stopped_on_deadline: false, elapsed_ms: 17, stdio_drained: true, stop: intent.verdict.stop });
    assert.equal(intent.statusPatch.stop.trigger, 'operator-request');
    assert.equal(intent.statusPatch.stop.tree_stop.state, 'unverified');
    assert.deepEqual(intent.close, { finishedAt, endCause: null, endCauseReason: 'not_proven',
      recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null }, reply: intent.close.reply });
    assert.match(intent.close.reply, /FAIL.*run stopped by an operator request/);
    assertSettled(runDir, intent, status);
  }, { agent: 'codex-build' });
});

test('the accepted stop records the shared verdict meta apart from finished_at', () =>
  withWorkerFixture(async ({ runDir, deps, execute }) => {
    const prepare = deps.prepareVerdict;
    let composed;
    deps.prepareVerdict = async (...args) => {
      const prepared = await prepare(...args);
      const before = snapshot(runDir);
      composed = composeVerdict(prepared);
      assert.throws(() => composeVerdict({ ...prepared, status: 'invented' }), /unknown run status "invented"/);
      assert.deepEqual(snapshot(runDir), before);
      return prepared;
    };
    const { meta } = await execute();
    assert.deepEqual(meta, JSON.parse(JSON.stringify({ ...composed, finished_at: meta.finished_at })));
    assert.deepEqual(json(runDir, 'meta.json'), meta);
  }));

test('a throw during apply leaves the intent replayable after the gate is released', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(finishedAt) });
  const clean = await withWorkerFixture(async ({ runDir, execute }) => {
    assert.ok(await execute());
    return recordedArtifacts(runDir);
  });
  await withWorkerFixture(async ({ runDir, status, execute, calls }) => {
    const stderr = t.mock.method(process.stderr, 'write', () => true);
    const linkSync = fs.linkSync;
    const link = t.mock.method(fs, 'linkSync', (source, target) => {
      if (target === path.join(runDir, 'reply.txt')) throw new Error('injected reply publication failure');
      return linkSync(source, target);
    });
    try {
      assert.equal(await execute(), null);
    } finally {
      link.mock.restore();
    }
    assert.deepEqual(calls, ['prepare', 'acquire', 'intent', 'report', 'apply', 'release']);
    assert.equal(liveTerminalAuthority(runDir), null);
    assert.match(stderr.mock.calls[0].arguments[0], /terminal authority denied: injected reply publication failure/);
    const frozen = readSettlementIntent(runDir);
    assert.equal(frozen.kind, 'present');
    assert.equal(exists(runDir, SETTLEMENT_CLOSE_FILE), true);
    assert.equal(exists(runDir, 'reply.txt'), false);
    assert.equal(exists(runDir, SETTLEMENT_SEAL_FILE), false);

    const gate = await acquireAttemptGate({ runDir, runId, role: 'closer' });
    try {
      assert.equal(gate.gated, true);
      applySettlementIntent(runDir, gate, frozen.value);
    } finally {
      await gate.release();
    }
    assertSettled(runDir, frozen.value, status);
    assert.deepEqual(recordedArtifacts(runDir), clean);
  });
});

for (const [label, expectedCalls, reason] of [
  ['missing proof', ['prepare', 'acquire', 'release'], /operatorStop must be an object/],
  ['invalid proof', ['prepare', 'acquire', 'release'], /operatorStop.childExit.signal is required/],
  ['unmarked', [], /operator-stop-unmarked/],
  ['existing verdict', ['prepare', 'acquire', 'release'], /verdict-present/],
  ['intent conflict', ['prepare', 'acquire', 'intent', 'release'], /Publication conflict/],
]) {
  test(`an accepted stop with ${label} refuses without writing terminal artifacts`, (t) =>
    withWorkerFixture(async ({ runDir, run, deps, calls, execute }) => {
      const stderr = t.mock.method(process.stderr, 'write', () => {
        assert.equal(liveTerminalAuthority(runDir), null);
        return true;
      });
      if (label === 'missing proof') delete run.operatorStop;
      if (label === 'invalid proof') run.operatorStop = { ...operatorStop, childExit: { code: 0, observedAt: acceptedAt } };
      if (label === 'existing verdict') write(runDir, 'meta.json', '');
      let before = snapshot(runDir);
      if (label === 'intent conflict') {
        const acquire = deps.acquireTerminalAuthority;
        deps.acquireTerminalAuthority = async (input) => {
          const authority = await acquire(input);
          // Model an immutable entry appearing after authority checked absence.
          write(runDir, SETTLEMENT_INTENT_FILE, 'conflicting publication\n');
          before = snapshot(runDir);
          return authority;
        };
      }
      assert.equal(await execute(), null);
      assert.deepEqual(snapshot(runDir), before);
      assert.deepEqual(calls, expectedCalls);
      assert.match(stderr.mock.calls[0].arguments[0], /terminal authority denied:/);
      assert.match(stderr.mock.calls[0].arguments[0], reason);
    }, { marked: label !== 'unmarked', agent: 'codex-build' }));
}

for (const [trigger, endCause] of [['exit', 'completed'], ['deadline', 'deadline_stop']]) {
  test(`a marked ${trigger} pass still uses the ordinary publication sequence and bytes`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(finishedAt) });
    const ordinaryArtifacts = (dir) => {
      assert.equal(exists(dir, SETTLEMENT_INTENT_FILE), false);
      return recordedArtifacts(dir, terminalFiles.filter((file) => file !== SETTLEMENT_INTENT_FILE));
    };
    const baseline = await withWorkerFixture(async ({ runDir, cfg, run, credential, writeReport }) => {
      const stopFields = { stopped_on_deadline: run.stoppedOnDeadline, elapsed_ms: run.elapsedMs,
        stdio_drained: run.stdioDrained, stop: buildStopRecord(run, runDir, cfg.agent) };
      const prepared = await prepareVerdict(runDir, cfg.agent, run.exit, { stopFields });
      const authority = await acquireTerminalAuthority({ runDir, credential });
      assert.equal(authority.authorized, true);
      try {
        const { gate } = authority;
        writeStatus(runDir, stopFields);
        writeReport(runDir);
        const { meta, reply } = publishVerdict(prepared, { gate });
        const observations = { finishedAt: meta.finished_at, endCause, recoveryDecision: NO_RECOVERY };
        assert.equal(closeWorkerAttempt(runDir, { observations, reply, gate }).settlement, 'settled');
        return ordinaryArtifacts(runDir);
      } finally {
        await authority.release();
      }
    }, { trigger });
    await withWorkerFixture(async ({ runDir, execute, calls }) => {
      assert.ok(await execute());
      assert.deepEqual(calls, ['prepare', 'acquire', 'report', 'publish', 'close', 'release', 'commit']);
      assert.deepEqual(ordinaryArtifacts(runDir), baseline);
    }, { trigger });
  });
}
