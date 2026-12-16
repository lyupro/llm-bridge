/** OW-098 D24 keeps stop polling scoped to one admitted pass and settles accepted stops through v2. */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { HEARTBEAT_INTERVAL_MS } from '../../src/home/lib/heartbeat.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { readSettlementIntent, SETTLEMENT_INTENT_FILE } from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { SETTLEMENT_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { stopRequestFile } from '../../src/home/lib/meta/run-stop-request.mjs';
import { writeStatus } from '../../src/home/lib/meta/run-state.mjs';
import { OPERATOR_STOP_REASON } from '../../src/home/lib/meta/verdict.mjs';
import { acquireTerminalAuthority } from '../../src/home/lib/runner/attempt-authority.mjs';
import { acquireAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { runCodex } from '../../src/home/lib/runner/codex-cmd.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { prepareLauncherHandoff } from '../../src/home/lib/runner/launcher-handoff.mjs';
import { closeWorkerAttempt } from '../../src/home/lib/runner/run-attempt-close.mjs';
import { attemptCredentialFor, setRun, setWorkerDir } from '../../src/home/lib/runner/run-context.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { applySettlementIntent } from '../../src/home/lib/runner/settlement-intent-apply.mjs';
import { publishSettlementIntent } from '../../src/home/lib/runner/settlement-intent.mjs';
import { publishStopRequest } from '../../src/home/lib/runner/stop-request.mjs';
import { admitWorker } from '../../src/home/lib/runner/worker-admission.mjs';
import { NO_RECOVERY } from '../../src/home/lib/runner/worker-terminal.mjs';
import { worker } from '../../src/home/lib/runner/worker.mjs';
import { AGENTS, collect, prepareVerdict, publishVerdict } from '../../src/home/lib/write-meta.mjs';
import { withTempTree } from '../temp-tree.mjs';
import { fakeCodexIdentity } from './codex-identity-fixture.mjs';

const parentId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const childId = 'da23cedd-6587-4a43-9957-a7fe233ddb09';
const requestId = '2e1d818b-d91b-4db4-b0f4-ea19581215b4';
const startedAt = '2026-12-05T19:35:00.000Z';
const write = (dir, name, data) => fs.writeFileSync(path.join(dir, name), data, 'utf8');
const writeJson = (dir, name, value) => write(dir, name, `${JSON.stringify(value)}\n`);
const json = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));

function makePass(root, role, runId) {
  const runDir = path.join(root, `2026-12-05_193500${runId ? '.rid1' : ''}_${role}`);
  const order = { agent: 'codex-scout', repo: root, is_git_repo: false, args: ['exec'],
    budget_minutes: 10, order_id: `OW-098-${role}` };
  fs.mkdirSync(runDir);
  writeJson(runDir, 'worker.json', order);
  writeStatus(runDir, { state: 'running', started_at: startedAt, repo: root });
  write(runDir, 'task.md', 'fixture task\n');
  const answer = 'The worker opens the attempt folder after admission and uses its recorded credential to check for a stop. '
    + 'The parent and recovery child share a worker process, but each checks its own folder and the generation recorded '
    + 'for that attempt at admission. A late request in the parent folder therefore leaves the child running.';
  writeJson(runDir, AGENTS[order.agent].result, { answer, summary: 'fixture summary',
    outcome: 'done', report_markdown: 'fixture report' });
  if (runId) {
    publishRunId(runDir, runId);
    writeStatus(runDir, { settlement_generation: 1 });
    fs.writeFileSync(path.join(runDir, RUN_REGISTRATION_FILE), runRegistrationBytes({
      version: 1, runId, settlementGeneration: 1, orderId: order.order_id, phase: '7.4g7f5',
      agent: order.agent, registeredAt: startedAt, requestedModel: 'test-model', requestedModelSource: 'family',
      repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
    }));
  }
  return { runDir, order };
}

function fakeCodex(t) {
  const children = [];
  const stop = t.mock.fn((child) => queueMicrotask(() => child.finish(null, 'SIGKILL')));
  t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.pid = 12345 + children.length;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.finish = (code = 0, signal = null) => {
      child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'command_execution' } })}\n`);
      child.emit('exit', code, signal);
      child.stdout.end();
      child.stderr.end();
      child.emit('close', code);
    };
    child.kill = () => { stop(child); return true; };
    children.push(child);
    return child;
  });
  t.mock.method(childProcess, 'spawnSync', (_command, args) => {
    const child = children.find(({ pid }) => String(pid) === args[1]);
    assert.ok(child, 'taskkill must name a spawned child');
    stop(child);
    return { status: 0 };
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return { children, stop };
}

function runWithFakeCodex(args, task, eventsPath, budget, options) {
  return runCodex(args, task, eventsPath, budget, { ...options, codex: fakeCodexIdentity() });
}

function withWorker(t, work, { marked = true } = {}) {
  return withTempTree('worker-stop-request-', async (root) => {
    const { runDir: parentDir, order } = makePass(root, 'parent', marked ? parentId : undefined);
    if (marked) {
      const handoff = await prepareLauncherHandoff(parentDir);
      assert.equal(handoff.marked, true);
      writeJson(parentDir, 'worker.json', { ...order, handoff_token: handoff.token });
    }
    const { children, stop } = fakeCodex(t);
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.parse(startedAt) });
    const heartbeat = async () => {
      t.mock.timers.tick(HEARTBEAT_INTERVAL_MS);
      await setImmediate();
    };
    const deps = {
      admitWorker, collect, prepareVerdict, publishVerdict, acquireTerminalAuthority, closeWorkerAttempt,
      publishSettlementIntent, applySettlementIntent, prepareChildHandoff: prepareLauncherHandoff,
      runCodex: t.mock.fn(async (...args) => {
        const pending = runWithFakeCodex(...args);
        children.at(-1).finish();
        return pending;
      }),
      reserveRecoveryChild: t.mock.fn(() => assert.fail('unexpected recovery reservation')),
      commitRunRecord: t.mock.fn(),
      exit: t.mock.fn(),
    };
    setWorkerDir(parentDir);
    try {
      await work({ root, parentDir, deps, children, stop, heartbeat, execute: () => worker(parentDir, deps) });
    } finally {
      setWorkerDir(null);
      setRun(null, null);
    }
  });
}

async function requestStop({ runDir, credential: { generation, runId } }) {
  const gate = await acquireAttemptGate({ runDir, runId, role: 'stop' });
  assert.equal(gate.gated, true);
  try {
    const result = publishStopRequest(runDir, gate, { ownerGeneration: generation, requestId, requestedAt: startedAt });
    assert.equal(result.outcome, 'published');
  } finally {
    await gate.release();
  }
}

const passOptions = (deps) => deps.runCodex.mock.calls.map(({ arguments: args }) => args[4]);

test('an unmarked worker pass omits stopRequest', { timeout: 5000 }, (t) =>
  withWorker(t, async ({ root, parentDir, deps, execute }) => {
    await execute();
    const [options] = passOptions(deps);
    assert.deepEqual(Object.keys(options), ['cwd', 'watchdog', 'onSendOutcome']);
    assert.equal(options.cwd, root);
    assert.equal(deps.exit.mock.calls[0].arguments[0], EXIT.OK, json(parentDir, 'meta.json').reason);
  }, { marked: false }));

test('parent and recovery child poll their own attempts when a late request addresses the parent', { timeout: 5000 }, (t) =>
  withWorker(t, async ({ root, parentDir, deps, children, stop, heartbeat, execute }) => {
    const { runDir: childDir, order } = makePass(root, 'child', childId);
    const reads = t.mock.method(fs, 'lstatSync');
    deps.publishVerdict = async (prepared, gateInput) => {
      const result = await publishVerdict(prepared, gateInput);
      if (prepared.runDir === parentDir) result.meta.continuation_eligibility = { automatic: { allowed: true } };
      return result;
    };
    deps.reserveRecoveryChild = t.mock.fn(() => ({ reserved: true, childDir, childRunId: childId, order }));
    deps.closeWorkerAttempt = t.mock.fn();
    const results = [];
    deps.runCodex = t.mock.fn(async (...args) => {
      const pending = runWithFakeCodex(...args);
      if (children.length === 2) await requestStop({ runDir: parentDir, credential: attemptCredentialFor(parentDir) });
      await heartbeat();
      children.at(-1).finish();
      const result = await pending;
      results.push(result);
      return result;
    });

    await execute();
    assert.deepEqual(passOptions(deps).map(({ stopRequest }) => stopRequest), [
      { runDir: parentDir, credential: attemptCredentialFor(parentDir) },
      { runDir: childDir, credential: attemptCredentialFor(childDir) },
    ]);
    assert.equal(attemptCredentialFor(parentDir).runId, parentId);
    assert.equal(attemptCredentialFor(childDir).runId, childId);
    assert.deepEqual(reads.mock.calls.map(({ arguments: [file] }) => file)
      .filter((file) => path.basename(file).startsWith('stop-request.')), [parentDir, childDir]
      .map((dir) => path.join(dir, stopRequestFile(attemptCredentialFor(dir).generation))));
    assert.equal(deps.reserveRecoveryChild.mock.callCount(), 1);
    assert.equal(stop.mock.callCount(), 0);
    assert.deepEqual(results.map(({ stop }) => stop.trigger), ['exit', 'exit']);
    assert.equal(deps.exit.mock.calls[0].arguments[0], EXIT.OK, json(childDir, 'meta.json').reason);
  }));

test('an accepted request settles the marked worker through v2 and reserves no recovery child', { timeout: 5000 }, (t) =>
  withWorker(t, async ({ parentDir, deps, children, stop, heartbeat, execute }) => {
    deps.runCodex = t.mock.fn(async (...args) => {
      const pending = runWithFakeCodex(...args);
      await requestStop(args[4].stopRequest);
      await heartbeat();
      return pending;
    });
    deps.publishVerdict = t.mock.fn(() => assert.fail('accepted stop must publish through the v2 intent'));
    deps.closeWorkerAttempt = t.mock.fn(() => assert.fail('accepted stop must apply the v2 intent'));
    deps.publishSettlementIntent = t.mock.fn((runDir, gate, intent) => {
      for (const file of ['meta.json', 'reply.txt', 'report.md', SETTLEMENT_INTENT_FILE]) {
        assert.equal(fs.existsSync(path.join(runDir, file)), false, file);
      }
      assert.equal(json(runDir, 'status.json').state, 'running');
      return publishSettlementIntent(runDir, gate, intent);
    });

    await execute();
    const [{ stopRequest }] = passOptions(deps);
    assert.deepEqual(stopRequest, { runDir: parentDir, credential: attemptCredentialFor(parentDir) });
    assert.equal(deps.publishSettlementIntent.mock.callCount(), 1);
    const intent = readSettlementIntent(parentDir).value;
    assert.equal(intent.version, 2);
    assert.equal(intent.proof.kind, 'owner_stop_observed');
    assert.equal(intent.proof.requestId, requestId);
    assert.equal(intent.verdict.status, 'FAIL');
    assert.equal(intent.verdict.reason, OPERATOR_STOP_REASON);
    assert.equal(intent.verdict.result_ok, true);
    assert.equal(intent.statusPatch.stop.trigger, 'operator-request');
    assert.equal(intent.statusPatch.stopped_on_deadline, false);
    assert.deepEqual(intent.close.recoveryDecision, NO_RECOVERY);
    assert.deepEqual(json(parentDir, 'meta.json'), intent.verdict);
    assert.equal(json(parentDir, SETTLEMENT_FILE).outcome, 'FAIL');
    assert.equal(deps.reserveRecoveryChild.mock.callCount(), 0);
    assert.equal(stop.mock.callCount(), 1);
    assert.equal(stop.mock.calls[0].arguments[0], children[0]);
    assert.equal(deps.commitRunRecord.mock.callCount(), 1);
    assert.equal(deps.exit.mock.calls[0].arguments[0], EXIT.FAIL);
  }));
