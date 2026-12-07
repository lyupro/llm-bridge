import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, appendFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { qualifyOpenCode } from '../../scripts/release-check/host-tool-opencode-qualify.mjs';

const stub = fileURLToPath(new URL('./fixtures/host-tool-opencode/fake-opencode.mjs', import.meta.url));
const sessionId = 'ses_plan84_interrupt';

async function qualify(t, { onCase, ...options } = {}, turn = 'interrupt') {
  const tree = await mkdtemp(path.join(os.tmpdir(), 'plan84-interrupt-test-'));
  t.after(() => rm(tree, { recursive: true, force: true, maxRetries: 5 }));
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

test('interrupts the OpenCode parent and releases the surviving writer in supervisor order', async (t) => {
  const { root, verdict } = await qualify(t);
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

test('cleans up when the receipt is withheld', async (t) => {
  const { root, verdict } = await qualify(t, { transformStubReceipt: () => '', timeoutMs: 4_000 });
  assert.equal(verdict.interrupted, false);
  assert.deepEqual(verdict.reasons, ['receipt-missing']);
  assert.deepEqual(verdict.steps, { sessionSeen: 1 });
  assert.equal(verdict.stubLaunches, 1);
  await assertCleanedBeforeRelease(root);
});

test('requires a receipt line whose newline is byte-exact', async (t) => {
  const { root, verdict } = await qualify(t, {
    transformStubReceipt: (receipt) => `${receipt}\r`, timeoutMs: 4_000,
  });
  assert.equal(verdict.interrupted, false);
  assert.deepEqual(verdict.reasons, ['receipt-missing']);
  assert.deepEqual(verdict.steps, { sessionSeen: 1 });
  await assertCleanedBeforeRelease(root);
});

test('requires a step_start session even when the held stub prints a receipt', async (t) => {
  const { root, verdict } = await qualify(t, { mode: 'no-step-start', timeoutMs: 4_000 });
  assert.equal(verdict.interrupted, false);
  assert.equal(verdict.sessionId, null);
  assert.deepEqual(verdict.reasons, ['session-unwitnessed']);
  assert.deepEqual(verdict.steps, {});
  assert.equal(verdict.stubLaunches, 1);
  await assertCleanedBeforeRelease(root);
});

test('rejects a parent that exits on its own while the tool waits', async (t) => {
  const { root, verdict } = await qualify(t, { transformStubReceipt: () => '', mode: 'exit-while-tool-waits' });
  assert.equal(verdict.interrupted, false);
  assert.deepEqual(verdict.reasons, ['parent-exited-early']);
  assert.deepEqual(verdict.steps, { sessionSeen: 1 });
  assert.equal(verdict.stubLaunches, 1);
  await assertCleanedBeforeRelease(root);
});

test('rejects a witnessed writer that dies after the parent exit and before release', async (t) => {
  const { root, verdict } = await qualify(t, {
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

test('rejects a released attempt whose stdout has extra bytes despite exit 0', async (t) => {
  let capture;
  const { verdict } = await qualify(t, {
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
  const { verdict } = await qualify(t, {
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

test('preserves the successful qualification and validator refusal', async (t) => {
  const [{ verdict: success }, { verdict: refusal }] = await Promise.all([
    qualify(t, {}, 'success'), qualify(t, {}, 'refusal'),
  ]);
  assert.equal(success.qualified, true);
  assert.equal(success.stubLaunches, 1);
  assert.equal(refusal.refused, true);
  assert.equal(refusal.stubLaunches, 0);
});
