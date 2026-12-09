/** Plan_85 D35: a crash can leave a registered Git-read key behind. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AGENTS } from '../../src/home/lib/agents.mjs';
import { HEARTBEAT_FILE } from '../../src/home/lib/heartbeat.mjs';
import { directoryDigest } from '../../src/home/lib/kernel-lock.mjs';
import { runLiveness } from '../../src/home/lib/meta/run-liveness.mjs';
import { probeProcessStart, PROCESS_START_TOLERANCE_MS } from '../../src/home/lib/process-identity.mjs';
import { gitReadRegistryDir, resolveBinding, tokenKey } from '../../src/home/lib/runner/git-binding.mjs';
import { publishGitReadBinding } from '../../src/home/lib/runner/git-read-publish.mjs';
import { gitRead } from '../../src/home/lib/runner/git-read.mjs';
import { startGitRead } from '../../src/home/lib/runner/worker-git-read.mjs';
import { withTempTree } from '../temp-tree.mjs';

const now = () => new Date();
const agent = Object.keys(AGENTS).find((name) => !AGENTS[name].writes);
const crashTargetUrl = new URL('../../src/home/lib/runner/git-read-crash-target.mjs', import.meta.url).href;

async function withWorker(work) {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { armGitReadLaunch, markArmedGitReadLaunches } from ${JSON.stringify(crashTargetUrl)};
    process.once('uncaughtException', () => {
      markArmedGitReadLaunches(Date.now());
      process.send('crashing');
    });
    process.once('message', (launch) => {
      armGitReadLaunch(launch);
      throw new Error('fixture crash');
    });
    setInterval(() => {}, 60_000);
    process.send('ready');
  `], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
  const closed = new Promise((resolve) => child.once('close', resolve));
  const nextMessage = () => Promise.race([
    once(child, 'message').then(([message]) => message),
    closed.then(() => assert.fail('worker exited before reporting its state')),
  ]);
  const stop = async () => {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  };
  try {
    assert.equal(await nextMessage(), 'ready');
    const startedAt = probeProcessStart(child.pid);
    assert.ok(Number.isFinite(startedAt), 'fixture worker must have an OS process start time');
    return await work({
      pid: child.pid, startedAt, stop,
      async beginCrash(launch) {
        const message = nextMessage();
        child.send(launch);
        assert.equal(await message, 'crashing');
      },
    });
  } finally {
    await stop();
  }
}

function writeJson(runDir, file, value) {
  fs.writeFileSync(path.join(runDir, file), JSON.stringify(value), 'utf8');
}

function withRegisteredWorker(work) {
  return withTempTree('git-read-crash-witness-', (homeRoot) => withWorker(async (worker) => {
    const stateDir = path.join(homeRoot, 'state');
    const runDir = path.join(homeRoot, 'run');
    fs.mkdirSync(runDir);
    const status = {
      state: 'running', pid: worker.pid, process_started_at: new Date(worker.startedAt).toISOString(),
      started_at: now().toISOString(), agent, repo: homeRoot,
    };
    writeJson(runDir, 'status.json', status);
    const { launchId, digest, recordFile, expiresAt } = publishGitReadBinding({
      runDir, homeRoot, agent, phase: null, repoRoot: homeRoot, budgetMinutes: 5, now: now(),
      grant: { paths: { kind: 'whole' }, operations: ['status'], target: { kind: 'uncommitted' }, history: null },
    });
    const order = {
      agent, repo: homeRoot,
      git_read: { launch_id: launchId, digest, record_file: recordFile, expires_at: expiresAt },
    };
    writeJson(runDir, 'worker.json', order);
    const { token } = await startGitRead({
      runDir, order, stateDir, now, worker: { pid: worker.pid, processStartedAt: worker.startedAt },
    });
    await work({ worker, status, runDir, homeRoot, stateDir, token, launchId });
  }));
}

function observeKey(t, { stateDir, token, homeRoot }, identityOptions = {}) {
  const registration = path.join(gitReadRegistryDir(stateDir), `${tokenKey(token)}.json`);
  assert.ok(fs.existsSync(registration), 'the key must still be registered at lookup');
  const input = { stateDir, token, expectedHomeId: directoryDigest(homeRoot), now: Date.now() };
  const resolve = (lookup) => resolveBinding({
    ...lookup,
    identity: { ...identityOptions, now: lookup.now },
    liveness: (options) => runLiveness({ ...options, ...identityOptions, now: lookup.now }),
  });
  const evidence = t.mock.fn(() => ({ ok: true, output: 'fixture status' }));
  const binding = resolve(input);
  const read = gitRead({ ...input, cwd: homeRoot, operation: 'status', resolve, evidence });
  return { binding, read, gitCalls: evidence.mock.callCount() };
}

function assertRefused(t, fixture, identityOptions) {
  const { binding, read, gitCalls } = observeKey(t, fixture, identityOptions);
  assert.deepEqual({ bindingOk: binding.ok, readOk: read.ok, gitCalls }, {
    bindingOk: false, readOk: false, gitCalls: 0,
  });
  assert.equal(read.outcome, 'git-evidence-unavailable');
  assert.equal(read.reason, binding.reason);
}

test('D35 1: a registered key resolves while the original worker is running', (t) => withRegisteredWorker((fixture) => {
  const { binding, read, gitCalls } = observeKey(t, fixture);
  assert.equal(binding.ok, true);
  assert.equal(binding.launchId, fixture.launchId);
  assert.equal(read.ok, true);
  assert.equal(gitCalls, 1);
}));

test('D35 2: recorded FAIL and closed status refuse a registered key', (t) => withRegisteredWorker((fixture) => {
  const finishedAt = now().toISOString();
  writeJson(fixture.runDir, 'meta.json', { status: 'FAIL', finished_at: finishedAt });
  writeJson(fixture.runDir, 'status.json', {
    ...fixture.status, state: 'finished', status: 'FAIL', finished_at: finishedAt,
  });
  assertRefused(t, fixture);
}));

test('D35 3: recorded FAIL with running status and a dead worker refuses a registered key', (t) =>
  withRegisteredWorker(async (fixture) => {
    writeJson(fixture.runDir, 'meta.json', { status: 'FAIL', finished_at: now().toISOString() });
    await fixture.worker.stop();
    assertRefused(t, fixture);
  }));

test('D35 4: a dead worker with no verdict cannot use a registered key', (t) => withRegisteredWorker(async (fixture) => {
  await fixture.worker.stop();
  assertRefused(t, fixture);
}));

function withReusedPid(work) {
  return withRegisteredWorker(async (fixture) => {
    await fixture.worker.stop();
    // D35 8.2: give the replacement a distinct generation even when ps rounds to seconds.
    await delay(PROCESS_START_TOLERANCE_MS + 1_000);
    await withWorker(async (replacement) => {
      assert.ok(replacement.startedAt - fixture.worker.startedAt > PROCESS_START_TOLERANCE_MS);
      // D35 8.2: alias the original PID at the OS boundary so the run record stays intact.
      const kill = (pid, signal) => process.kill(pid === fixture.worker.pid ? replacement.pid : pid, signal);
      const probe = (pid) => pid === fixture.worker.pid ? replacement.startedAt : probeProcessStart(pid);
      await work(fixture, { kill, probe });
    });
  });
}

test('D35 5: a reused PID with an inconclusive identity probe refuses a registered key', (t) =>
  withReusedPid((fixture, identityOptions) => assertRefused(t, fixture, { ...identityOptions, probe: () => null })));

test('D35 6: a fresh heartbeat cannot authorize a reused PID', (t) =>
  withReusedPid((fixture, identityOptions) => {
    fs.writeFileSync(path.join(fixture.runDir, HEARTBEAT_FILE), `${Date.now()}\n`, 'utf8');
    assertRefused(t, fixture, identityOptions);
  }));

test('D35 7: an alive worker in the crash handler cannot use a registered key', (t) =>
  withRegisteredWorker(async (fixture) => {
    // D35: keep the original worker alive and its verdict unwritten after the marker is published.
    await fixture.worker.beginCrash({ stateDir: fixture.stateDir, launchId: fixture.launchId });
    assertRefused(t, fixture);
  }));
