/** OW-149 (2026-12-22): a fresh heartbeat outlived its worker and blocked continue twice. */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { HEARTBEAT_FILE } from '../../src/home/lib/heartbeat.mjs';
import { probeProcessStart } from '../../src/home/lib/process-identity.mjs';
import { continuationRefusal, resumeRefusal, retryRefusal } from '../../src/home/lib/runner/continuation.mjs';
import { withTempTree } from '../temp-tree.mjs';

test('finished grant checks release a reused pid and block a matching worker despite a fresh heartbeat', () =>
  withTempTree('finished-pid-reuse-', async (root) => {
    const run = 'previous';
    const runDir = path.join(root, run);
    fs.mkdirSync(runDir);
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
      stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true,
    });
    const closed = new Promise((resolve) => child.once('close', resolve));
    try {
      await once(child, 'spawn');
      const actualStart = probeProcessStart(child.pid);
      assert.ok(Number.isFinite(actualStart) && actualStart > 0, 'the OS must report the test child start');

      const orderId = 'ow-149';
      const chain = [run];
      const grant = { run, reason: 'continue the ordered work' };
      const options = { agent: 'codex-advisor', phase: 'advise' };
      const finishedAt = new Date(actualStart - 18_000).toISOString();
      const status = {
        state: 'finished', status: 'OK', pid: child.pid, process_started_at: actualStart - 60_000,
        finished_at: finishedAt, order_id: orderId, ...options,
      };
      const statusPath = path.join(runDir, 'status.json');
      fs.writeFileSync(statusPath, JSON.stringify(status), 'utf8');
      fs.writeFileSync(path.join(runDir, 'meta.json'), JSON.stringify({ status: 'OK', finished_at: finishedAt }), 'utf8');
      fs.writeFileSync(path.join(runDir, HEARTBEAT_FILE), 'progress\n', 'utf8');

      const continueRun = () => continuationRefusal(root, chain, true, orderId, grant, options);
      const retryRun = () => retryRefusal(root, chain, true, orderId, grant);
      const resumeRun = () => resumeRefusal(root, chain, orderId, grant, options);

      assert.equal(continueRun(), null);
      assert.match(retryRun(), /ended OK/);
      assert.match(resumeRun(), /ended OK/);

      fs.writeFileSync(statusPath, JSON.stringify({ ...status, process_started_at: actualStart }), 'utf8');
      for (const refusal of [continueRun(), retryRun(), resumeRun()]) {
        assert.match(refusal, /its worker may still be (editing the worktree|alive and writing)/);
      }
    } finally {
      child.stdin.end();
      await closed;
    }
  }));
