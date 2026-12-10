/** Guards OW-098 D22's exclusive per-attempt gate and release on holder death. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {
  directoryDigest, kernelLockAddress, kernelLockStrategy, tryHoldSocket,
} from '../../src/home/lib/kernel-lock.mjs';
import {
  acquireAttemptGate, ATTEMPT_GATE_ROLES, ATTEMPT_GATE_TIMING, attemptGateAddress, parseAttemptGateHolder,
  requireHeldAttemptGate, tryAttemptGate,
} from '../../src/home/lib/runner/attempt-gate.mjs';
import { isRunId, publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { withTempTree } from '../temp-tree.mjs';

const runId = 'c0e8ab00-09df-4d97-a9fe-65d9782f9036';
const nextRunId = 'da23cedd-6587-4a43-9957-a7fe233ddb09';
const timing = { waitMs: 0, retryMs: 10, answerTimeoutMs: 500 };
const socketTests = {
  skip: kernelLockStrategy() === null ? 'kernel socket locks are only used on Windows and Linux' : false,
};
const validHolder = { pid: 123, role: 'launcher', runId, token: 'holder-token', acquiredAt: '2026-12-05T18:20:00.000Z' };
const moduleUrl = new URL('../../src/home/lib/runner/attempt-gate.mjs', import.meta.url).href;
const childSource = `
  import assert from 'node:assert/strict';
  import { acquireAttemptGate } from ${JSON.stringify(moduleUrl)};
  const [runDir, runId] = process.argv.slice(1);
  const gate = await acquireAttemptGate({ runDir, runId, role: 'worker', timing: ${JSON.stringify(timing)} });
  assert.equal(gate.gated, true);
  process.send('ready');
  setInterval(() => {}, 1_000);
`;

function options(runDir, role) {
  return { runDir, runId, role, timing };
}

async function killChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

test('attempt gate timing and roles are fixed and frozen', () => {
  assert.deepEqual(ATTEMPT_GATE_TIMING, { waitMs: 30_000, retryMs: 100, answerTimeoutMs: 1_000 });
  assert.ok(Object.isFrozen(ATTEMPT_GATE_TIMING));
  assert.deepEqual(ATTEMPT_GATE_ROLES, ['launcher', 'worker', 'closer', 'stop']);
  assert.ok(Object.isFrozen(ATTEMPT_GATE_ROLES));
});

test('requiring a held gate binds it to the directory and its recorded run ID', () =>
  withTempTree('attempt-gate-binding-', (root) => {
    const runDir = path.join(root, '2026-12-05_182000.rid1_slug');
    fs.mkdirSync(runDir);
    publishRunId(runDir, runId);
    const gate = { gated: true, runDir, runId };

    for (const [candidate, message] of [
      [undefined, /held attempt gate/],
      [{ ...gate, gated: false }, /held attempt gate/],
      [{ ...gate, runDir: root }, /gate directory/],
      [{ ...gate, runId: nextRunId }, /gate run ID/],
    ]) {
      assert.throws(() => requireHeldAttemptGate(runDir, candidate), { code: 'EATTEMPTGATE', message });
    }
    assert.equal(requireHeldAttemptGate(runDir, gate), runId);
  }));

test('addresses share a directory identity across aliases and distinguish successive attempts', async () => {
  await withTempTree('attempt-address-', (tree) => {
    const alias = `${tree}${path.sep}.${path.sep}`;
    for (const platform of ['win32', 'linux']) {
      const address = attemptGateAddress(tree, runId, platform);
      assert.equal(address, kernelLockAddress('attempt', directoryDigest(tree, { suffix: runId }), platform));
      assert.equal(attemptGateAddress(alias, runId, platform), address);
      assert.notEqual(attemptGateAddress(tree, nextRunId, platform), address);
    }
    assert.equal(attemptGateAddress(tree, runId, 'darwin'), null);
    assert.equal(attemptGateAddress(tree, runId), attemptGateAddress(tree, runId, process.platform));
  });
});

test('addresses reject legacy and invalid run ids and name a missing directory', async () => {
  await withTempTree('attempt-invalid-', (tree) => {
    for (const invalidId of [`legacy-v1-${runId}`, 'not-a-uuid']) {
      assert.throws(() => attemptGateAddress(tree, invalidId, 'darwin'), TypeError);
    }
    const missing = path.join(tree, 'missing');
    assert.throws(() => attemptGateAddress(missing, runId), {
      name: 'Error', message: `attempt gate could not find run directory ${missing}`,
    });
  });
});

test('acquisition rejects an unknown role', async () => {
  await withTempTree('attempt-role-', async (tree) => {
    for (const acquire of [acquireAttemptGate, tryAttemptGate]) {
      await assert.rejects(acquire({ ...options(tree, 'other'), platform: 'darwin' }), TypeError);
    }
  });
});

test('an unsupported platform returns a no-op release without creating a listener', async () => {
  await withTempTree('attempt-unsupported-', async (tree) => {
    for (const acquire of [acquireAttemptGate, tryAttemptGate]) {
      const { release, ...status } = await acquire({
        ...options(tree, 'stop'), platform: 'darwin', createServer: () => assert.fail('listener created'),
      });
      assert.deepEqual(status, { gated: false, unsupported: true });
      assert.equal(await release(), undefined);
    }
  });
});

test('holder parsing accepts known roles and rejects bad records and fields', () => {
  for (const role of ATTEMPT_GATE_ROLES) {
    const holder = { ...validHolder, role };
    assert.deepEqual(parseAttemptGateHolder(JSON.stringify(holder)), holder);
  }
  for (const line of ['{', 'null', '[]', 'true', '123', '"holder"', undefined]) {
    assert.equal(parseAttemptGateHolder(line), null);
  }
  const invalidFields = {
    pid: [undefined, null, 0, -1, 1.5, '123', true],
    role: [undefined, null, '', 'Launcher', 'other', 1],
    runId: [undefined, null, '', 1, {}, []],
    token: [undefined, null, '', 1, {}, []],
    acquiredAt: [undefined, null, '', 1, {}, []],
  };
  for (const [key, values] of Object.entries(invalidFields)) {
    for (const value of values) {
      assert.equal(parseAttemptGateHolder(JSON.stringify({ ...validHolder, [key]: value })), null, key);
    }
  }
});

test('a same-process waiter times out with the holder and acquires after idempotent release', socketTests, async () => {
  await withTempTree('attempt-held-', async (tree) => {
    const first = await acquireAttemptGate(options(tree, 'launcher'));
    let waiter;
    let next;
    try {
      const { release, ...status } = first;
      assert.deepEqual(status, { gated: true, runDir: tree, runId });
      assert.equal(typeof release, 'function');
      waiter = await acquireAttemptGate({ ...options(tree, 'closer'), timing: { ...timing, waitMs: 50 } });
      assert.deepEqual(Object.keys(waiter).sort(), ['busy', 'gated', 'holder']);
      assert.equal(waiter.gated, false);
      assert.equal(waiter.busy, true);
      assert.deepEqual(waiter.holder, {
        pid: process.pid, role: 'launcher', runId, token: waiter.holder.token, acquiredAt: waiter.holder.acquiredAt,
      });
      assert.ok(isRunId(waiter.holder.token));
      assert.ok(Number.isFinite(Date.parse(waiter.holder.acquiredAt)));
      const releasing = first.release();
      assert.equal(first.release(), releasing);
      await releasing;
      next = await acquireAttemptGate(options(tree, 'closer'));
      assert.equal(next.gated, true);
    } finally {
      await first.release?.();
      await waiter?.release?.();
      await next?.release?.();
    }
  });
});

test('a silent holder refuses with a null diagnosis', socketTests, async () => {
  await withTempTree('attempt-silent-', async (tree) => {
    const release = await tryHoldSocket(attemptGateAddress(tree, runId));
    let waiter;
    try {
      waiter = await acquireAttemptGate(options(tree, 'stop'));
      assert.deepEqual(waiter, { gated: false, busy: true, holder: null });
    } finally {
      await waiter?.release?.();
      await release();
    }
  });
});

test('tryAttemptGate probes exclusivity, defers without querying the holder, and can reacquire after release', socketTests, async () => {
  await withTempTree('attempt-try-', async (tree) => {
    let listeners = 0;
    let connections = 0;
    const createServer = (handler) => {
      listeners += 1;
      return net.createServer(handler).on('connection', () => { connections += 1; });
    };
    const first = await tryAttemptGate({ runDir: tree, runId, role: 'worker', createServer });
    let busy;
    let next;
    try {
      const { release, ...status } = first;
      assert.deepEqual(status, { gated: true, runDir: tree, runId });
      assert.equal(listeners, 2);

      const started = performance.now();
      busy = await tryAttemptGate({ runDir: tree, runId, role: 'closer', createServer });
      const elapsedMs = performance.now() - started;
      assert.ok(elapsedMs < 2_000, `busy attempt took ${elapsedMs} ms`);
      assert.deepEqual(busy, { gated: false, busy: true });
      assert.equal(listeners, 3);
      assert.equal(connections, 0);

      await release();
      next = await tryAttemptGate({ runDir: tree, runId, role: 'closer', createServer });
      assert.equal(next.gated, true);
      assert.equal(listeners, 5);
    } finally {
      await first.release?.();
      await busy?.release?.();
      await next?.release?.();
    }
  });
});

test('tryAttemptGate refuses when a second listener succeeds', async () => {
  await withTempTree('attempt-try-self-check-', async (tree) => {
    const createServer = () => {
      const server = new EventEmitter();
      server.listen = () => queueMicrotask(() => server.emit('listening'));
      server.close = (callback) => callback();
      server.unref = () => {};
      return server;
    };
    await assert.rejects(
      tryAttemptGate({ ...options(tree, 'closer'), platform: 'win32', createServer }),
      { message: 'attempt gate self-check failed: a second listener succeeded' },
    );
  });
});

test('hard-killing the child holder lets the parent acquire without waiting', socketTests, async () => {
  await withTempTree('attempt-killed-', async (tree) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childSource, '--', tree, runId], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true,
    });
    let waiter;
    let gate;
    try {
      const [ready] = await once(child, 'message', { signal: AbortSignal.timeout(5_000) });
      assert.equal(ready, 'ready');
      waiter = await acquireAttemptGate(options(tree, 'closer'));
      assert.equal(waiter.gated, false);
      assert.equal(waiter.busy, true);
      assert.equal(waiter.holder.pid, child.pid);
      await killChild(child);
      // D22 relies on kernel release so a successor can acquire without a cleanup step.
      gate = await acquireAttemptGate(options(tree, 'closer'));
      assert.equal(gate.gated, true);
      assert.deepEqual(fs.readdirSync(tree), []);
    } finally {
      await killChild(child);
      await waiter?.release?.();
      await gate?.release?.();
    }
  });
});
