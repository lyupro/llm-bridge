/** OW-098 7.4g7c (D24) restricts stop to the named attempt and forbids signalling its owner. */
import assert from 'node:assert/strict';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { stop } from '../../cli/stop.mjs';
import { readJson } from '../../src/home/lib/meta/paths.mjs';
import { ATTEMPT_OWNER_FILE, attemptOwnerBytes } from '../../src/home/lib/meta/run-attempt-owner.mjs';
import { RUN_REGISTRATION_FILE, runRegistrationBytes } from '../../src/home/lib/meta/run-registration-record.mjs';
import { SETTLEMENT_CLOSE_FILE, settlementCloseBytes } from '../../src/home/lib/meta/run-settlement-close.mjs';
import { SETTLEMENT_INTENT_FILE, readSettlementIntent, settlementIntentBytes } from '../../src/home/lib/meta/run-settlement-intent.mjs';
import { SETTLEMENT_FILE } from '../../src/home/lib/meta/run-settlement.mjs';
import { readStopRequest, stopRequestFile } from '../../src/home/lib/meta/run-stop-request.mjs';
import { tryAttemptGate } from '../../src/home/lib/runner/attempt-gate.mjs';
import { issueAttemptHandoff } from '../../src/home/lib/runner/attempt-handoff.mjs';
import { worktreeSnapshot } from '../../src/home/lib/runner/git-state.mjs';
import { stopMarkedAttempt } from '../../src/home/lib/runner/marked-stop.mjs';
import { resolveProjectRunsDir } from '../../src/home/lib/runner/project-dir.mjs';
import { newRunId, publishRunId, RUN_ID_FILE, RUN_ID_VERSION } from '../../src/home/lib/runner/run-id.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const realSpawnSync = spawnSync;
const startedAt = '2026-12-05T19:35:00.000Z';
const finishedAt = '2026-12-05T19:35:01.000Z';
const launcher = { pid: 123, processStartedAt: Date.parse(startedAt) };
const close = {
  finishedAt,
  endCause: 'infrastructure_failure',
  endCauseReason: null,
  recoveryDecision: { disposition: 'not_applicable', childRunId: null, reason: null },
  reply: 'FAIL — previous intent',
};

const write = (dir, name, bytes) => fs.writeFileSync(path.join(dir, name), bytes, 'utf8');
const read = (dir, name) => fs.readFileSync(path.join(dir, name));
const writeStatus = (dir, status) => write(dir, 'status.json', JSON.stringify(status));
const snapshot = (dir) => Object.fromEntries(fs.readdirSync(dir).map((name) => [name, read(dir, name)]));

function register(runDir) {
  publishRunId(runDir, runId);
  write(runDir, RUN_REGISTRATION_FILE, runRegistrationBytes({
    version: 1, runId, settlementGeneration: 1, orderId: 'OW-098', phase: '7.4g6c1', agent: 'codex-build',
    registeredAt: startedAt, requestedModel: 'test-model', requestedModelSource: 'family',
    repositoryIdentity: { version: 1, gitCommonDir: '/registered/.git', rootCommits: [], reason: null },
  }));
}

function withRun(work, { marked = true } = {}) {
  return withTempTree('stop-marked-', (root) => {
    const project = path.join(root, 'project');
    const runsRoot = path.join(root, 'runs');
    fs.mkdirSync(project);
    const projectRuns = resolveProjectRunsDir(runsRoot, project).dir;
    const runDir = path.join(projectRuns, marked ? '2026-12-05_193500.rid1_stop' : '2026-12-05_193500_stop');
    fs.mkdirSync(runDir, { recursive: true });
    const status = {
      state: 'running', pid: 987, agent: 'codex-build', repo: project, started_at: startedAt,
      ...(marked && { settlement_generation: 1 }),
    };
    writeStatus(runDir, status);
    if (marked) register(runDir);
    const stopRun = (run = runDir) => stop({ run, cwd: project, runsRootPath: runsRoot });
    return work({ runDir, project, projectRuns, status, stopRun });
  });
}

async function seedOwner(runDir) {
  const { issued } = await issueAttemptHandoff({ runDir, runId, ...launcher, now: () => new Date(startedAt) });
  assert.equal(issued, true);
}

async function assertGateReleased(runDir) {
  const gate = await tryAttemptGate({ runDir, runId, role: 'closer' });
  assert.equal(gate.gated, true);
  await gate.release();
}

function spyOnSignals(t, { kill = () => {}, processListing } = {}) {
  const killSpy = t.mock.method(process, 'kill', kill);
  const startCommand = process.platform === 'win32' ? 'powershell.exe' : 'ps';
  const spawnSpy = t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    if (command === 'taskkill') assert.fail('stop must not invoke taskkill for a marked attempt');
    if (processListing && command === startCommand) return { status: 0, stdout: processListing };
    return realSpawnSync(command, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawnSpy.mock.restore();
    syncBuiltinESMExports();
  });
  return killSpy;
}

const calls = (spy) => spy.mock.calls.map(({ arguments: args }) => args);

test('stop closes only the named marked attempt when its recorded owner is gone', (t) =>
  withRun(async ({ runDir, project, projectRuns, status, stopRun }) => {
    await seedOwner(runDir);
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: project }).status, 0);
    write(runDir, 'state-before.txt', worktreeSnapshot(project));
    write(project, 'left-behind.txt', 'evidence\n');
    const siblingName = '2026-12-05_193501_sibling';
    const sibling = path.join(projectRuns, siblingName);
    fs.mkdirSync(sibling);
    writeStatus(sibling, { ...status, settlement_generation: undefined });
    writeStatus(runDir, { ...status, recovery: { automatic: true, child: siblingName } });
    const siblingBefore = snapshot(sibling);
    const kill = spyOnSignals(t, {
      kill() {
        throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      },
    });

    assert.deepEqual(await stopRun(path.basename(runDir)), {
      exitCode: 0,
      output: `Stopped run ${runDir}: its owner had already exited; recorded FAIL verdict.`,
    });
    assert.deepEqual(calls(kill), [[launcher.pid, 0]], 'only the recorded owner gets a signal-0 identity probe');
    assert.deepEqual(snapshot(sibling), siblingBefore);
    const verdict = readJson(path.join(runDir, 'meta.json'));
    assert.equal(verdict.status, 'FAIL');
    assert.match(verdict.reason, /current worktree differs from state-before\.txt in: left-behind\.txt/);
    assert.equal(readJson(path.join(runDir, 'status.json')).state, 'failed');
    assert.equal(readSettlementIntent(runDir).value.proof.identity, 'dead');
    assert.ok(fs.existsSync(path.join(runDir, SETTLEMENT_FILE)));
    await assertGateReleased(runDir);
  }));

test('stop probes the writer before replaying a saved close intent', (t) =>
  withRun(async ({ runDir, stopRun }) => {
    const writerPid = 456;
    const ownerBytes = attemptOwnerBytes({
      version: 1, runId, generation: 2, owner: { role: 'closer', ...launcher, pid: writerPid },
      handoff: null, updatedAt: finishedAt,
    });
    const intentBytes = settlementIntentBytes({
      version: 1, runId, ownerGeneration: 2,
      proof: { kind: 'owner_gone', ownerRole: 'launcher', ownerPid: launcher.pid, ownerGeneration: 1, identity: 'dead' },
      verdict: { status: 'FAIL', finished_at: finishedAt },
      statusPatch: { state: 'failed', status: 'FAIL', finished_at: finishedAt },
      close,
    });
    write(runDir, ATTEMPT_OWNER_FILE, ownerBytes);
    write(runDir, SETTLEMENT_INTENT_FILE, intentBytes);
    const before = snapshot(runDir);
    const kill = spyOnSignals(t, {
      kill() {
        assert.deepEqual(snapshot(runDir), before);
        throw Object.assign(new Error('writer departed'), { code: 'ESRCH' });
      },
    });

    assert.deepEqual(await stopRun(), {
      exitCode: 0,
      output: `Stopped run ${runDir}: its owner had already exited; completed the recorded close FAIL verdict.`,
    });
    assert.deepEqual(calls(kill), [[writerPid, 0]]);
    assert.deepEqual(read(runDir, ATTEMPT_OWNER_FILE), ownerBytes);
    assert.deepEqual(read(runDir, SETTLEMENT_INTENT_FILE), intentBytes);
    assert.equal(read(runDir, 'reply.txt').toString('utf8').trimEnd(), close.reply);
    assert.ok(fs.existsSync(path.join(runDir, SETTLEMENT_FILE)));
  }));

test('stop requests a live marked owner to stop without sending a signal', (t) =>
  withRun(async ({ runDir }) => {
    await seedOwner(runDir);
    const before = snapshot(runDir);
    const startTime = process.platform === 'win32' ? startedAt.replace('Z', '0000Z') : 'Sat Dec  5 19:35:00 2026';
    const kill = spyOnSignals(t, { processListing: `${launcher.pid} ${startTime}\n` });
    const onRequested = t.mock.fn();
    assert.deepEqual(await stopMarkedAttempt(runDir, { waitMs: 0, onRequested }), {
      exitCode: 1,
      output: 'Stop requested; the worker has not answered yet. Wait with attach, or repeat stop.',
    });
    const request = readStopRequest(runDir, 1);
    assert.equal(request.kind, 'present');
    assert.deepEqual(calls(onRequested), [[`Stop requested for run ${runDir} (request ${request.value.requestId}).`]]);
    assert.deepEqual(calls(kill), [[launcher.pid, 0]]);
    const file = stopRequestFile(1);
    assert.deepEqual(snapshot(runDir), { ...before, [file]: read(runDir, file) });
    await assertGateReleased(runDir);
  }));

test('stop refuses a gate held by another process without changing the attempt', (t) =>
  withRun(async ({ runDir, stopRun }) => {
    const moduleUrl = new URL('../../src/home/lib/runner/attempt-gate.mjs', import.meta.url).href;
    const holder = spawn(process.execPath, ['--input-type=module', '-e', `
      import { tryAttemptGate } from ${JSON.stringify(moduleUrl)};
      const [runDir, runId] = process.argv.slice(1);
      const gate = await tryAttemptGate({ runDir, runId, role: 'worker' });
      if (!gate.gated) throw new Error('test worker could not take the attempt gate');
      process.once('disconnect', () => gate.release());
      process.send('ready');
    `, runDir, runId], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const exited = once(holder, 'exit');
    try {
      const [message] = await once(holder, 'message', { signal: AbortSignal.timeout(5_000) });
      assert.equal(message, 'ready');
      const before = snapshot(runDir);
      const kill = spyOnSignals(t);
      assert.deepEqual(await stopRun(), {
        exitCode: 1,
        output: `Run ${runDir} is being closed or stopped by another process; nothing was changed. Try again shortly.`,
      });
      assert.equal(kill.mock.callCount(), 0);
      assert.deepEqual(snapshot(runDir), before);
    } finally {
      if (holder.connected) holder.disconnect();
      assert.deepEqual(await exited, [0, null]);
    }
  }));

test('legacy verdicts name their successor and a marked verdict without close facts is refused', (t) =>
  withRun(async ({ runDir, projectRuns, status, stopRun }) => {
    const childName = '2026-12-05_193501_automatic';
    const childDir = path.join(projectRuns, childName);
    fs.mkdirSync(childDir);
    writeStatus(childDir, {
      ...status, resumed_from: path.basename(runDir),
      recovery: { automatic: true, attempt: 2, parent: path.basename(runDir) },
    });
    const finished = { ...status, state: 'finished', recovery: { automatic: true, child: childName } };
    writeStatus(runDir, finished);
    write(runDir, 'meta.json', '{"status":"FAIL"}');
    const kill = spyOnSignals(t);
    const unmarked = await stopRun();

    register(runDir);
    writeStatus(runDir, { ...finished, settlement_generation: 1 });
    // A registration in the legacy directory name still uses the legacy verdict path.
    const markedDir = path.join(projectRuns, '2026-12-05_193500.rid1_stop');
    fs.cpSync(runDir, markedDir, { recursive: true });
    const dirs = [runDir, markedDir, childDir];
    const before = dirs.map(snapshot);
    assert.deepEqual(await stopRun(), unmarked);
    assert.deepEqual(await stopRun(markedDir), {
      exitCode: 1,
      output: `Run ${markedDir} has a verdict (FAIL) but no close facts; its settlement cannot be completed and nothing was changed.`,
    });
    assert.deepEqual(unmarked, {
      exitCode: 0,
      output: `Run ${runDir} already has a verdict (FAIL); no changes made.` +
        ` It was continued automatically in ${childDir} (state: running); to stop that run, use llm-bridge stop ${childName}.`,
    });
    assert.deepEqual(dirs.map(snapshot), before);
    assert.equal(kill.mock.callCount(), 0);
  }, { marked: false }));

test('stop refuses a partial close without a verdict and leaves the attempt unchanged', (t) =>
  withRun(async ({ runDir, stopRun }) => {
    await seedOwner(runDir);
    write(runDir, SETTLEMENT_CLOSE_FILE, settlementCloseBytes({ version: 1, runId, ...close }));
    const before = snapshot(runDir);
    const kill = spyOnSignals(t);

    assert.deepEqual(await stopRun(), {
      exitCode: 1,
      output: `Run ${runDir} could not be stopped (verdict-invalid); nothing was changed.`,
    });
    assert.equal(kill.mock.callCount(), 0);
    assert.deepEqual(snapshot(runDir), before);
    await assertGateReleased(runDir);
  }));

test('stop reports an unresolved missing owner and leaves the attempt unchanged', (t) =>
  withRun(async ({ runDir, stopRun }) => {
    const before = snapshot(runDir);
    const kill = spyOnSignals(t);
    assert.deepEqual(await stopRun(), {
      exitCode: 1,
      output: `Run ${runDir} could not be stopped (owner-absent); nothing was changed.`,
    });
    assert.equal(kill.mock.callCount(), 0);
    assert.deepEqual(snapshot(runDir), before);
    await assertGateReleased(runDir);
  }));

test('stop refuses an unsupported gate without probing or writing', () =>
  withRun(async ({ runDir }) => {
    const before = snapshot(runDir);
    const unexpected = () => assert.fail('unsupported gates must not open a listener or probe the owner');
    assert.deepEqual(await stopMarkedAttempt(runDir, {
      gateOptions: { platform: 'darwin', createServer: unexpected }, identityOptions: { kill: unexpected },
    }), {
      exitCode: 1,
      output: `Run ${runDir} cannot be stopped on this host (attempt gate unavailable); nothing was changed.`,
    });
    assert.deepEqual(snapshot(runDir), before);
  }));

test('marked stop pins a readable run ID before looking at a verdict', () =>
  withRun(async ({ runDir }) => {
    write(runDir, 'meta.json', '{"status":"FAIL"}');
    const before = snapshot(runDir);
    assert.deepEqual(await stopMarkedAttempt(runDir), {
      exitCode: 1,
      output: `Run ${runDir} has no readable run id; it was not changed.`,
    });
    assert.deepEqual(snapshot(runDir), before);
  }, { marked: false }));

test('marked stop refuses an attempt whose run ID changes during gate acquisition', (t) =>
  withRun(async ({ runDir }) => {
    const before = snapshot(runDir);
    const replacement = JSON.stringify({ version: RUN_ID_VERSION, runId: newRunId() });
    const kill = t.mock.fn();
    assert.deepEqual(await stopMarkedAttempt(runDir, {
      gateOptions: {
        createServer(...args) {
          write(runDir, RUN_ID_FILE, replacement);
          return createServer(...args);
        },
      },
      identityOptions: { kill },
    }), {
      exitCode: 1,
      output: `Run ${runDir} could not be stopped (gate-mismatch); nothing was changed.`,
    });
    assert.equal(kill.mock.callCount(), 0);
    assert.deepEqual(snapshot(runDir), { ...before, [RUN_ID_FILE]: Buffer.from(replacement, 'utf8') });
    await assertGateReleased(runDir);
  }));

for (const [label, statusBytes, exitCode, message] of [
  ['unreadable', 'broken JSON', 1, 'has no readable status.json; it was not changed.'],
  ['not running', '{"state":"finished"}', 0, 'is not marked running (state: finished); no changes made.'],
]) {
  test(`marked stop preserves the legacy response when status is ${label}`, () =>
    withRun(async ({ runDir, stopRun }) => {
      write(runDir, 'status.json', statusBytes);
      const before = snapshot(runDir);
      assert.deepEqual(await stopRun(), { exitCode, output: `Run ${runDir} ${message}` });
      assert.deepEqual(snapshot(runDir), before);
    }));
}

test('stop preserves the refusal for an unverifiable marker', () =>
  withRun(async ({ runDir, stopRun }) => {
    write(runDir, RUN_REGISTRATION_FILE, 'invalid registration');
    const before = snapshot(runDir);
    assert.deepEqual(await stopRun(), {
      exitCode: 1,
      output: `Run ${runDir} has an unverifiable attempt marker; use attach or unlock.`,
    });
    assert.deepEqual(snapshot(runDir), before);
  }));
