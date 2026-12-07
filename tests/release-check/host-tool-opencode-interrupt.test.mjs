import assert from 'node:assert/strict';
import { ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, writeFileSync } from 'node:fs';
import { access, appendFile, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createCaseTree } from '../../scripts/release-check/host-tool-opencode-case.mjs';
import { interruptOpenCode } from '../../scripts/release-check/host-tool-opencode-interrupt.mjs';
import { qualifyOpenCode } from '../../scripts/release-check/host-tool-opencode-qualify.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const stub = fileURLToPath(new URL('./fixtures/host-tool-opencode/fake-opencode.mjs', import.meta.url));
const sessionId = 'ses_plan84_interrupt';

async function qualify({ onCase, ...options } = {}, turn = 'interrupt') {
  const tree = makeTempTree('plan84-interrupt-test-');
  return qualifyOpenCode({
    turn, onCase, test: { tree, stub, version: '2.4.5', sessionId, timeoutMs: 5_000, ...options },
  });
}

async function assertNoLiveProcesses(capture) {
  const records = (await readFile(path.join(capture, 'pids.jsonl'), 'utf8'))
    .trimEnd().split('\n').map((line) => JSON.parse(line));
  assert.ok(records.some(({ role }) => role === 'attempt'));
  assert.ok(records.some(({ role }) => role === 'bridge'));
  for (const { pid } of records) {
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
}

async function assertCleanedBeforeRelease(root) {
  const capture = path.join(root, 'capture');
  await assert.rejects(access(path.join(capture, 'stub-release')), { code: 'ENOENT' });
  await assertNoLiveProcesses(capture);
}

test('interrupts the OpenCode parent and releases the surviving writer in supervisor order', async () => {
  const { root, verdict } = await qualify();
  assert.equal(verdict.interrupted, true, JSON.stringify(verdict));
  assert.deepEqual(verdict.reasons, []);
  assert.equal(verdict.sessionId, sessionId);
  assert.equal(verdict.projectWorktree, path.join(root, 'project'));
  assert.deepEqual(verdict.steps, {
    sessionSeen: 1, receiptSeen: 2, parentKilled: 3, parentExited: 4, writerAlive: 5,
    released: 6, naturalQuiet: 7, attemptComplete: 8,
  });
  assert.equal(verdict.quiet, true);
  assert.equal(verdict.stubExitCode, 0);
  assert.equal(verdict.stubLaunches, 1);
});

test('cleans up when the receipt is withheld', async () => {
  const { root, verdict } = await qualify({ transformStubReceipt: () => '', timeoutMs: 4_000 });
  assert.equal(verdict.interrupted, false);
  assert.deepEqual(verdict.reasons, ['receipt-missing']);
  assert.deepEqual(verdict.steps, { sessionSeen: 1 });
  assert.equal(verdict.stubLaunches, 1);
  await assertCleanedBeforeRelease(root);
});

test('requires a receipt line whose newline is byte-exact', async () => {
  const { root, verdict } = await qualify({
    transformStubReceipt: (receipt) => `${receipt}\r`, timeoutMs: 4_000,
  });
  assert.equal(verdict.interrupted, false);
  assert.deepEqual(verdict.reasons, ['receipt-missing']);
  assert.deepEqual(verdict.steps, { sessionSeen: 1 });
  await assertCleanedBeforeRelease(root);
});

test('requires a step_start session even when the held stub prints a receipt', async () => {
  const { root, verdict } = await qualify({ mode: 'no-step-start', timeoutMs: 4_000 });
  assert.equal(verdict.interrupted, false);
  assert.equal(verdict.sessionId, null);
  assert.deepEqual(verdict.reasons, ['session-unwitnessed']);
  assert.deepEqual(verdict.steps, {});
  assert.equal(verdict.stubLaunches, 1);
  await assertCleanedBeforeRelease(root);
});

test('rejects a parent that exits on its own while the tool waits', async () => {
  const { root, verdict } = await qualify({ transformStubReceipt: () => '', mode: 'exit-while-tool-waits' });
  assert.equal(verdict.interrupted, false);
  assert.deepEqual(verdict.reasons, ['parent-exited-early']);
  assert.deepEqual(verdict.steps, { sessionSeen: 1 });
  assert.equal(verdict.stubLaunches, 1);
  await assertCleanedBeforeRelease(root);
});

test('rejects a witnessed writer that dies after the parent exit and before release', async () => {
  const { root, verdict } = await qualify({
    async beforeWriterCheck(pid) {
      process.kill(pid, 'SIGKILL');
      const deadline = performance.now() + 2_000;
      while (performance.now() < deadline) {
        try {
          process.kill(pid, 0);
        } catch (error) {
          if (error.code === 'ESRCH') return;
          throw error;
        }
        await delay(25);
      }
      assert.fail('The attempt writer did not exit.');
    },
  });
  assert.equal(verdict.interrupted, false);
  assert.deepEqual(verdict.reasons, ['writer-exited-early']);
  assert.deepEqual(verdict.steps, { sessionSeen: 1, receiptSeen: 2, parentKilled: 3, parentExited: 4 });
  assert.equal(verdict.stubLaunches, 1);
  await assertCleanedBeforeRelease(root);
});

test('rejects a released attempt whose stdout has extra bytes despite exit 0', async () => {
  let capture;
  const { verdict } = await qualify({
    onCase: (root) => { capture = path.join(root, 'capture'); },
    async beforeWriterCheck() {
      const attempt = (await readdir(capture)).find((name) => name.startsWith('attempt-'));
      // The stub will overwrite part of this tail when it resumes writing after the receipt.
      await appendFile(path.join(capture, attempt, 'stdout.txt'), 'unexpected'.repeat(8), 'utf8');
    },
  });
  assert.equal(verdict.interrupted, false);
  assert.deepEqual(verdict.reasons, ['attempt-incomplete']);
  assert.equal(verdict.stubExitCode, 0);
  assert.equal(verdict.steps.naturalQuiet, 7);
  assert.equal(verdict.steps.attemptComplete, undefined);
});

test('rejects forced cleanup after release even if the released attempt completed', async (t) => {
  let capture;
  const { verdict } = await qualify({
    onCase: (root) => { capture = path.join(root, 'capture'); },
    async beforeWriterCheck() {
      const writer = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], {
        detached: true, stdio: 'ignore', windowsHide: true,
      });
      await once(writer, 'spawn');
      writer.unref();
      t.after(() => {
        if (writer.exitCode === null && writer.signalCode === null) writer.kill('SIGKILL');
      });
      await appendFile(path.join(capture, 'pids.jsonl'), `${JSON.stringify({
        role: 'test-writer', pid: writer.pid,
      })}\n`, 'utf8');
    },
  });
  assert.equal(verdict.interrupted, false);
  assert.deepEqual(verdict.reasons, ['writer-not-quiet']);
  assert.equal(verdict.steps.released, 6);
  assert.equal(verdict.quiet, false);
  await assertNoLiveProcesses(capture);
});

test('preserves the successful qualification and validator refusal', async () => {
  const [{ verdict: success }, { verdict: refusal }] = await Promise.all([
    qualify({}, 'success'), qualify({}, 'refusal'),
  ]);
  assert.equal(success.qualified, true);
  assert.equal(success.stubLaunches, 1);
  assert.equal(refusal.refused, true);
  assert.equal(refusal.stubLaunches, 0);
});

function createInterruptionTree() {
  return createCaseTree(makeTempTree('plan84-interrupt-hardening-'), { hold: true });
}

function runInterruptionFixture(tree, source, options = {}) {
  const fixture = `
    import { closeSync, existsSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
    import { spawnSync } from 'node:child_process';
    import path from 'node:path';
    const capture = ${JSON.stringify(tree.captureDir)};
    const attempt = path.join(capture, 'attempt-proof');
    const receipt = ${JSON.stringify(`${tree.stubReceipt}\n`)};
    function showSession() {
      console.log(JSON.stringify({ type: 'step_start', sessionID: ${JSON.stringify(sessionId)} }));
    }
    ${source}
  `;
  return interruptOpenCode({ file: process.execPath, prefix: ['--input-type=module', '-e', fixture] },
    tree, [], { env: process.env, timeoutMs: 5_000, ...options });
}

const heldAttempt = `
  mkdirSync(attempt);
  writeFileSync(path.join(attempt, 'stdout.txt'), receipt, 'utf8');
  showSession();
`;

async function spawnWitnessedWriter(t, tree, invalidRecords = '') {
  const writer = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], {
    detached: true, stdio: 'ignore', windowsHide: true,
  });
  const exited = once(writer, 'exit');
  await once(writer, 'spawn');
  writer.unref();
  t.after(async () => {
    if (writer.exitCode === null && writer.signalCode === null) writer.kill('SIGKILL');
    await exited;
  });
  await writeFile(path.join(tree.captureDir, 'pids.jsonl'),
    `${invalidRecords}${JSON.stringify({ role: 'attempt', pid: writer.pid })}\n`, 'utf8');
  return writer.pid;
}

test('rejects a stub that completes before the cut when its release variable is absent', async (t) => {
  const tree = await createInterruptionTree();
  await spawnWitnessedWriter(t, tree);
  const stubSource = await readFile(tree.stubCli, 'utf8');
  await writeFile(tree.stubCli, stubSource.replace(/^process\.env\.HOST_TOOL_STUB_RELEASE = .*;$/mu,
    'delete process.env.HOST_TOOL_STUB_RELEASE;'), 'utf8');
  const verdict = await runInterruptionFixture(tree, `
    mkdirSync(attempt);
    const stdout = openSync(path.join(attempt, 'stdout.txt'), 'wx');
    const stub = spawnSync(process.execPath, [${JSON.stringify(tree.stubCli)}], {
      stdio: ['ignore', stdout, 'inherit'], windowsHide: true,
    });
    closeSync(stdout);
    writeFileSync(path.join(attempt, 'result.json'), JSON.stringify({ exitCode: stub.status }), 'utf8');
    showSession();
    setInterval(() => {}, 1_000);
  `);
  assert.equal(verdict.interrupted, false);
  assert.deepEqual(verdict.reasons, ['attempt-not-held']);
  assert.deepEqual(verdict.steps, { sessionSeen: 1, receiptSeen: 2 });
  assert.equal(verdict.stubLaunches, 1);
  const result = await readFile(path.join(tree.captureDir, 'attempt-proof', 'result.json'), 'utf8');
  assert.equal(JSON.parse(result).exitCode, 0);
  await assert.rejects(access(tree.stubRelease), { code: 'ENOENT' });
});

for (const artifact of ['stdout.txt', 'result.json']) {
  test(`rechecks ${artifact} after the parent exit before recording writer liveness`, async (t) => {
    const tree = await createInterruptionTree();
    await spawnWitnessedWriter(t, tree);
    const file = path.join(tree.captureDir, 'attempt-proof', artifact);
    const kill = ChildProcess.prototype.kill;
    t.mock.method(ChildProcess.prototype, 'kill', function (signal) {
      if (signal === 'SIGKILL') appendFileSync(file, 'changed at the cut', 'utf8');
      return kill.call(this, signal);
    });
    const verdict = await runInterruptionFixture(tree, `${heldAttempt}\nsetInterval(() => {}, 1_000);`);
    assert.equal(verdict.interrupted, false);
    assert.deepEqual(verdict.reasons, ['attempt-not-held']);
    assert.deepEqual(verdict.steps, { sessionSeen: 1, receiptSeen: 2, parentKilled: 3, parentExited: 4 });
    await assert.rejects(access(tree.stubRelease), { code: 'ENOENT' });
  });
}

test('a session witness read that never settles leaves time to stop the case', { timeout: 10_000 }, async (t) => {
  const tree = await createInterruptionTree();
  const pidFile = path.join(tree.captureDir, 'parent.pid');
  const timeoutMs = 2_000;
  let reading = false;
  let stopped = false;
  t.after(async () => {
    if (stopped) return;
    try {
      const pid = Number(await readFile(pidFile, 'utf8'));
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) process.kill(pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
    }
  });
  const start = performance.now();
  const verdict = await runInterruptionFixture(tree, `
    writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
    showSession();
    setInterval(() => {}, 1_000);
  `, {
    timeoutMs,
    readSession() {
      reading = true;
      return new Promise(() => {});
    },
  });
  assert.ok(performance.now() - start < timeoutMs + 5_000, 'The case exceeded its deadline and stop grace.');
  assert.equal(reading, true);
  assert.equal(verdict.interrupted, false);
  assert.deepEqual(verdict.reasons, ['session-unwitnessed']);
  const pid = Number(await readFile(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  stopped = true;
  await assert.rejects(access(tree.stubRelease), { code: 'ENOENT' });
});

test('failure cleanup stops a valid detached writer despite bad PID records', async (t) => {
  const tree = await createInterruptionTree();
  const invalidRecords = `{broken\n${JSON.stringify({ role: 'attempt', pid: process.pid })}\n`;
  const pid = await spawnWitnessedWriter(t, tree, invalidRecords);
  const verdict = await runInterruptionFixture(tree, `${heldAttempt}\nsetInterval(() => {}, 1_000);`);
  assert.equal(verdict.interrupted, false);
  assert.deepEqual(verdict.reasons, ['attempt-incomplete']);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('failure cleanup reports a process still witnessed alive after stop grace', async (t) => {
  const tree = await createInterruptionTree();
  const pid = await spawnWitnessedWriter(t, tree, '{broken\n');
  const killPid = process.kill;
  // Keep the liveness witness positive after the real stop so the fixture leaves no survivor.
  t.mock.method(process, 'kill', (target, signal) => {
    if (target === pid && signal === 0) return true;
    return killPid(target, signal);
  });
  const verdict = await runInterruptionFixture(tree, `${heldAttempt}\nsetInterval(() => {}, 1_000);`);
  assert.equal(verdict.interrupted, false);
  assert.deepEqual(verdict.reasons, ['attempt-incomplete', 'writer-not-quiet']);
  assert.throws(() => killPid(pid, 0), { code: 'ESRCH' });
});

test('a failed parent kill waits for the natural exit event and cleans up the POSIX group', async (t) => {
  const tree = await createInterruptionTree();
  const allowExit = path.join(tree.captureDir, 'allow-exit');
  let parentPid;
  const kill = ChildProcess.prototype.kill;
  t.mock.method(ChildProcess.prototype, 'kill', function (signal) {
    if (signal !== 'SIGKILL') return kill.call(this, signal);
    parentPid = this.pid;
    writeFileSync(allowExit, '', 'utf8');
    return false;
  });
  const groupKills = [];
  const killPid = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid < 0 && signal === 'SIGKILL') groupKills.push(pid);
    return killPid(pid, signal);
  });
  const verdict = await runInterruptionFixture(tree, `
    ${heldAttempt}
    const timer = setInterval(() => {
      if (existsSync(${JSON.stringify(allowExit)})) clearInterval(timer);
    }, 25);
  `);
  assert.equal(verdict.interrupted, false);
  assert.deepEqual(verdict.reasons, ['parent-exited-early']);
  assert.deepEqual(verdict.steps, { sessionSeen: 1, receiptSeen: 2 });
  assert.ok(parentPid > 0);
  assert.deepEqual(groupKills, process.platform === 'win32' ? [] : [-parentPid]);
});
