/** OW-098 D24 wires the stop request to the active Codex child and its first trigger. */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { HEARTBEAT_INTERVAL_MS } from '../../src/home/lib/heartbeat.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { stopRequestFile } from '../../src/home/lib/meta/run-stop-request.mjs';
import { writeStatus } from '../../src/home/lib/meta/run-state.mjs';
import { acquireAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { acceptAttemptHandoff, issueAttemptHandoff } from '../../src/home/lib/runner/attempt-handoff.mjs';
import { runCodex } from '../../src/home/lib/runner/codex-cmd.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { createStopObservation } from '../../src/home/lib/runner/stop-record.mjs';
import { publishStopRequest } from '../../src/home/lib/runner/stop-request.mjs';
import { validateOperatorStop } from '../../src/home/lib/runner/worker-accepted-stop.mjs';
import { withTempTree } from '../temp-tree.mjs';
import { fakeCodexIdentity } from './codex-identity-fixture.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const requestId = 'da23cedd-6587-4a43-9957-a7fe233ddb09';
const requestedAt = '2026-12-05T19:35:00.000Z';
const resultKeys = ['exit', 'stoppedOnDeadline', 'watchdog', 'elapsedMs', 'stdioDrained', 'arrivals', 'stop', 'send'];
const stderr = (runDir) => fs.readFileSync(path.join(runDir, 'stderr.log'), 'utf8');

function withMarkedPass(work) {
  return withTempTree('codex-stop-request-', async (root) => {
    const runDir = path.join(root, '2026-12-05_193500.rid1_parent');
    fs.mkdirSync(runDir);
    publishRunId(runDir, runId);
    writeStatus(runDir, { state: 'running', started_at: requestedAt, settlement_generation: 1 });
    fs.writeFileSync(path.join(runDir, RUN_REGISTRATION_FILE), runRegistrationBytes({
      version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4g7f5',
      agent: 'codex-scout', registeredAt: requestedAt, requestedModel: 'test-model', requestedModelSource: 'family',
      repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
    }));
    const handoff = await issueAttemptHandoff({ runDir, runId });
    assert.equal(handoff.issued, true);
    const admission = await acceptAttemptHandoff({ runDir, runId, token: handoff.token });
    assert.equal(admission.accepted, true);
    return work({ runDir, credential: admission.credential });
  });
}

async function publish({ runDir, credential }, heldGate) {
  const gate = heldGate ?? await acquireAttemptGate({ runDir, runId, role: 'stop' });
  assert.equal(gate.gated, true);
  try {
    const { outcome } = publishStopRequest(runDir, gate, { ownerGeneration: credential.generation, requestId, requestedAt });
    assert.equal(outcome, 'published');
  } finally {
    if (!heldGate) await gate.release();
  }
}

function fakeCodex(t) {
  const child = new EventEmitter();
  child.pid = 12345;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const firstKill = Promise.withResolvers();
  const kill = t.mock.fn(() => { firstKill.resolve(); return true; });
  child.kill = kill;
  t.mock.method(childProcess, 'spawn', () => child);
  t.mock.method(childProcess, 'spawnSync', () => { kill(); return { status: 0 }; });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const exit = (code = null, signal = 'SIGKILL') => child.emit('exit', code, signal);
  const close = (code = null) => {
    child.stdout.end();
    child.stderr.end();
    child.emit('close', code);
  };
  return { child, kill, killed: firstKill.promise, exit, close };
}

function start(t, runDir, { deadlineMs, ...options } = {}) {
  const fake = fakeCodex(t);
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.parse(requestedAt) });
  const pending = runCodex([], 'fixture task', path.join(runDir, 'events.jsonl'),
    deadlineMs === undefined ? null : deadlineMs / 60_000,
    { graceMs: 100, ...options, codex: fakeCodexIdentity() });
  const advance = async (ms = HEARTBEAT_INTERVAL_MS) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  return { ...fake, pending, advance };
}

for (const watchdogOn of [true, false]) {
  test(`a heartbeat accepts a live request with watchdog ${watchdogOn ? 'on' : 'off'}`, { timeout: 5000 }, (t) =>
    withMarkedPass(async (stopRequest) => {
      const { runDir } = stopRequest;
      const check = t.mock.fn();
      const watchdog = watchdogOn ? { intervalMs: 300, check, record: () => ({ checks: check.mock.callCount() }) } : undefined;
      const run = start(t, runDir, { stopRequest, watchdog });
      await run.advance();
      await publish(stopRequest);
      await run.advance(HEARTBEAT_INTERVAL_MS - 1);
      assert.equal(run.kill.mock.callCount(), 0);
      await run.advance(1);
      await run.killed;
      assert.equal(run.kill.mock.callCount(), 1);
      run.exit();
      run.close();
      const result = await run.pending;
      assert.equal(result.stoppedOnDeadline, false);
      assert.equal(result.stop.trigger, 'operator-request');
      assert.equal(result.stdioDrained, true);
      assert.equal(result.operatorStop.requestId, requestId);
      assert.equal(result.operatorStop.acceptedAt, new Date(Date.parse(requestedAt) + 2 * HEARTBEAT_INTERVAL_MS).toISOString());
      assert.equal(validateOperatorStop(result.operatorStop), true);
      assert.equal(result.watchdog?.checks > 0, watchdogOn);
      assert.equal(stderr(runDir).trim(), `run-codex: accepted operator stop request ${requestId}`);
    }));
}

test('a later deadline preserves operator stop and stdio is still bounded after exit', { timeout: 5000 }, (t) =>
  withMarkedPass(async (stopRequest) => {
    const { runDir } = stopRequest;
    const run = start(t, runDir, { stopRequest, deadlineMs: HEARTBEAT_INTERVAL_MS + 20 });
    await publish(stopRequest);
    await run.advance();
    await run.killed;
    await run.advance(25);
    run.exit();
    await run.advance(100);
    const result = await run.pending;
    assert.equal(result.stop.trigger, 'operator-request');
    assert.equal(result.stoppedOnDeadline, false);
    assert.equal(result.stdioDrained, false);
    assert.equal(validateOperatorStop(result.operatorStop), true);
    assert.equal(result.operatorStop.requestId, requestId);
    assert.equal(result.operatorStop.kill.method, process.platform === 'win32' ? 'taskkill' : 'signal');
    assert.equal(stderr(runDir).trim(), `run-codex: accepted operator stop request ${requestId}`);
  }));

test('the deadline retries the kill when Codex survives an accepted operator stop', { timeout: 5000 }, (t) =>
  withMarkedPass(async (stopRequest) => {
    const { runDir } = stopRequest;
    const run = start(t, runDir, { stopRequest, deadlineMs: HEARTBEAT_INTERVAL_MS + 20 });
    childProcess.spawnSync.mock.mockImplementationOnce(() => ({ status: 1 }));
    await publish(stopRequest);
    await run.advance();
    await run.killed;
    await run.advance(19);
    assert.equal(run.kill.mock.callCount(), 1);

    await run.advance(1);
    const killCountAtDeadline = run.kill.mock.callCount();
    run.exit();
    run.close();
    const result = await run.pending;

    assert.equal(killCountAtDeadline, 2);
    assert.equal(result.stoppedOnDeadline, false);
    assert.equal(result.stop.trigger, 'operator-request');
    assert.equal(result.operatorStop.requestId, requestId);
    assert.deepEqual(result.operatorStop.kill, process.platform === 'win32'
      ? { method: 'kill', status: null, error: 'taskkill exited with status 1' }
      : { method: 'signal', status: null, error: null });
    assert.equal(stderr(runDir).trim(), `run-codex: accepted operator stop request ${requestId}`);
  }));

test('D24 keeps the first operator kill evidence when a later kill has a different result', () => {
  const stop = createStopObservation(true);
  const firstKill = { method: 'taskkill', status: 0, error: null };
  assert.equal(stop.acceptOperatorStop({ requestId, acceptedAt: requestedAt }), true);
  stop.kill(firstKill);
  stop.kill({ method: 'kill', status: null, error: 'taskkill exited with status 1' });
  stop.exit(null, 'SIGKILL');
  assert.deepEqual(stop.operatorStopFacts().kill, firstKill);
});

async function deadlineRun(t, runDir, stopRequest) {
  const run = start(t, runDir, { stopRequest, deadlineMs: HEARTBEAT_INTERVAL_MS - 20 });
  if (stopRequest) await publish(stopRequest);
  await run.advance(HEARTBEAT_INTERVAL_MS - 20);
  assert.equal(run.kill.mock.callCount(), 1);
  await run.advance(20);
  assert.equal(run.kill.mock.callCount(), 1);
  run.exit();
  run.close();
  const result = await run.pending;
  assert.equal(result.stop.trigger, 'deadline');
  assert.equal(result.stoppedOnDeadline, true);
  assert.deepEqual(Object.keys(result), resultKeys);
  return { result, stderr: stderr(runDir) };
}

test('a deadline that fires first refuses acceptance and matches the legacy deadline result', { timeout: 5000 }, async (t) => {
  let baseline;
  await t.test('legacy deadline', (tt) => withTempTree('codex-deadline-', async (runDir) => {
    baseline = await deadlineRun(tt, runDir);
  }));
  await t.test('marked deadline with pending request', (tt) => withMarkedPass(async (stopRequest) => {
    const actual = await deadlineRun(tt, stopRequest.runDir, stopRequest);
    assert.deepEqual(actual, baseline);
  }));
});

test('a stream error that fires first refuses acceptance before the child exits', { timeout: 5000 }, (t) =>
  withMarkedPass(async (stopRequest) => {
    const { runDir } = stopRequest;
    const eventsPath = path.join(runDir, 'events.jsonl');
    const broken = new PassThrough();
    const createWriteStream = fs.createWriteStream;
    t.mock.method(fs, 'createWriteStream', (file, options) =>
      file === eventsPath ? broken : createWriteStream(file, options));
    const run = start(t, runDir, { stopRequest });
    await publish(stopRequest);
    broken.destroy(new Error('events disk full'));
    await run.killed;
    await run.advance();
    assert.equal(run.kill.mock.callCount(), 1);
    run.exit();
    run.close();
    const result = await run.pending;
    assert.deepEqual(Object.keys(result), resultKeys);
    assert.equal(result.stop.trigger, 'stream-error');
    assert.equal(result.stoppedOnDeadline, false);
    assert.match(stderr(runDir), /cannot write events\.jsonl: events disk full/);
    assert.doesNotMatch(stderr(runDir), /accepted operator stop request/);
  }));

test('without stopRequest no request file is accessed and the result includes send', { timeout: 5000 }, (t) =>
  withMarkedPass(async (stopRequest) => {
    const { runDir, credential } = stopRequest;
    await publish(stopRequest);
    const file = path.join(runDir, stopRequestFile(credential.generation));
    const watchers = ['lstatSync', 'statSync', 'readFileSync', 'existsSync'].map((method) => t.mock.method(fs, method));
    const run = start(t, runDir);
    await run.advance();
    run.exit(0, null);
    run.close(0);
    assert.deepEqual(Object.keys(await run.pending), resultKeys);
    assert.equal(stderr(runDir), '');
    assert.equal(run.kill.mock.callCount(), 0);
    for (const watcher of watchers) assert.equal(watcher.mock.calls.some((call) => call.arguments[0] === file), false);
  }));

test('a busy attempt gate defers acceptance to the next tick', { timeout: 5000 }, (t) =>
  withMarkedPass(async (stopRequest) => {
    const { runDir } = stopRequest;
    const gate = await acquireAttemptGate({ runDir, runId, role: 'stop' });
    assert.equal(gate.gated, true);
    const run = start(t, runDir, { stopRequest });
    const listen = t.mock.method(net.Server.prototype, 'listen');
    try {
      await publish(stopRequest, gate);
      await run.advance();
      assert.equal(listen.mock.callCount(), 1);
      assert.equal(run.kill.mock.callCount(), 0);
    } finally {
      await gate.release();
    }
    await run.advance(HEARTBEAT_INTERVAL_MS - 1);
    assert.equal(listen.mock.callCount(), 1);
    await run.advance(1);
    await run.killed;
    run.exit();
    run.close();
    assert.equal((await run.pending).operatorStop.requestId, requestId);
  }));

test('finish drains a pending gate attempt at exit and logs its failure once', { timeout: 5000 }, (t) =>
  withMarkedPass(async (stopRequest) => {
    const { runDir } = stopRequest;
    await publish(stopRequest);
    const run = start(t, runDir, { stopRequest });
    const server = new net.Server();
    const listen = t.mock.method(server, 'listen', () => server);
    t.mock.method(net, 'createServer', () => server);
    await run.advance();
    assert.equal(listen.mock.callCount(), 1);
    run.exit(0, null);
    run.close(0);
    await run.advance();
    assert.equal(listen.mock.callCount(), 1);
    assert.equal(await Promise.race([run.pending, setImmediate('in flight')]), 'in flight');
    server.emit('error', new Error('test gate failure'));
    const result = await run.pending;
    assert.equal(result.stop.trigger, 'exit');
    assert.deepEqual(Object.keys(result), resultKeys);
    assert.equal(run.kill.mock.callCount(), 0);
    assert.equal(stderr(runDir).trim(), 'run-codex: stop request poll failed: test gate failure');
  }));
