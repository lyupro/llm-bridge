/** OW-150: simultaneous launchers share a cold check and wait through registration. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { kernelLockStrategy, tryHoldSocket } from '../../src/home/lib/kernel-lock.mjs';
import { orderInputName } from '../../src/home/lib/order-schema.mjs';
import { repeatHintLine, runLine, startedLine } from '../../src/home/lib/run-receipts.mjs';
import { acquireOrderClaim, orderClaimAddress } from '../../src/home/lib/runner/order-claim.mjs';
import { RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import {
  runSandboxSetupTransaction, sandboxSetupLockAddress,
} from '../../src/home/lib/runner/sandbox-setup-transaction.mjs';
import { setupPauseMs, startStartupDeadline } from '../../src/home/lib/runner/startup-timing.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import {
  ALIVE, READY, WINDOWS, assertAction, assertRefused, assertStarted, fixture, folders, launch, launchWithIpc, readJson, takeCalls,
} from './sandbox-setup-launch-fixture.mjs';

async function withLaunches(work) {
  const launches = [];
  const start = (tree, settings) => {
    const launch = launchWithIpc(tree, settings);
    launches.push(launch);
    return launch;
  };
  const stop = setTimeout(() => {
    for (const { child } of launches) child.kill();
  }, 15_000);
  try {
    await work(start);
  } finally {
    clearTimeout(stop);
    for (const { child } of launches) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    await Promise.all(launches.map(({ done }) => done));
  }
}

test('a second launcher waits six seconds for the first check to be published', WINDOWS, async (t) => {
  const tree = fixture(t);
  const second = { ...tree, ...tree.repository('second-order') };
  await withLaunches(async (start) => {
    const holder = start(tree, { holdRegistration: true });
    assert.equal(await holder.message, 'registering');
    const waiter = start(second, { observeContention: true });
    assert.equal(await waiter.message, 'setup-contended');
    assert.deepEqual(folders(second), []);
    await delay(6_000);
    holder.child.send('proceed');
    const [firstResult, secondResult] = await Promise.all([holder.done, waiter.done]);
    const first = assertStarted(tree, firstResult).status.startup;
    assert.equal(secondResult.status, 0, secondResult.stderr);
    const waiting = assertStarted(second, { ...secondResult, stderr: '' }, 'record').status.startup;
    assert.equal(secondResult.stderr,
      'Waited at least 5 seconds for the sandbox setup lock (limit 90 seconds). No run exists yet.\n');
    assert.deepEqual(takeCalls(tree), [...READY, ...ALIVE, ...READY]);
    assert.ok(waiting.setup_lock_wait_ms >= 6_000, JSON.stringify(waiting));
    assert.equal(waiting.setup_lock_limit_ms, 90_000);
    assert.equal(Object.hasOwn(waiting, 'live_check_ms'), false);
    assert.ok(Date.parse(waiting.setup_lock_acquired_at) > Date.parse(first.setup_lock_acquired_at));
    assert.equal(first.setup_key, path.basename(tree.record).slice(0, 12));
    assert.equal(waiting.setup_key, first.setup_key);
    assert.ok(first.setup_lock_hold_ms >= 6_000, JSON.stringify(first));
    assert.ok(waiting.total_ms >= waiting.setup_lock_wait_ms);
  });
});

test('five distinct orders share one live check against a cold setup', WINDOWS, async (t) => {
  const tree = fixture(t);
  const orders = [tree, ...[2, 3, 4, 5].map((number) => ({ ...tree, ...tree.repository(`order-${number}`) }))];
  await withLaunches(async (start) => {
    const outputs = await Promise.all(orders.map((order) => start(order).done));
    const sources = outputs.map((output, index) => {
      const order = orders[index];
      const names = folders(order);
      assert.equal(output.status, 0, output.stderr);
      assert.equal(names.length, 1);
      const { sandbox_probe: { source } } = readJson(path.join(order.project, names[0], 'status.json'));
      assert.match(output.stderr, /^(?:Waited at least \d+ seconds for the sandbox setup lock \(limit [\d.]+ seconds\)\. No run exists yet\.\n)*$/);
      assertStarted(order, { ...output, stderr: '' }, source);
      return source;
    });
    assert.deepEqual(sources.sort(), ['live', 'record', 'record', 'record', 'record']);
    assert.deepEqual(takeCalls(tree).sort(), [...orders.flatMap(() => READY), ...ALIVE].sort());
  });
});

test('a launch keeps its claim time in the setup budget', WINDOWS, async (t) => {
  const tree = fixture(t);
  const address = sandboxSetupLockAddress(tree.recordRoot, path.basename(tree.record, '.json'));
  const release = await tryHoldSocket(address);
  assert.equal(typeof release, 'function');
  try {
    const result = launch(tree, { claimElapsedMs: 60_000, setupElapsedSteps: [35_000] });
    assertRefused(result, 'sandbox-setup-deferred', /after waiting 35(?:\.\d+)? seconds/);
    assert.doesNotMatch(result.stderr, /Waited at least/);
    assert.deepEqual(takeCalls(tree), READY);
    assert.deepEqual(folders(tree), []);
    assert.equal(fs.existsSync(tree.recordRoot), false);
  } finally {
    await release();
  }
  assertStarted(tree, launch(tree));
});

test('expiry before and after the setup lock leaves a fresh next launch', WINDOWS, (t) => {
  const tree = fixture(t);
  for (const [settings, waited] of [
    [{ claimElapsedMs: 115_000 }, '0'],
    [{ setupElapsedSteps: [115_000] }, '115(?:\\.\\d+)?'],
  ]) {
    const result = launch(tree, settings);
    assertRefused(result, 'sandbox-setup-deferred', new RegExp(`after waiting ${waited} seconds`));
    assert.match(result.stderr, /Repeating the same order is safe and costs nothing/);
    assert.deepEqual(takeCalls(tree), READY);
    assert.deepEqual(folders(tree), []);
    assert.equal(fs.existsSync(tree.recordRoot), false);
  }
  assertStarted(tree, launch(tree));
  assert.deepEqual(takeCalls(tree), [...READY, ...ALIVE]);
  const next = { ...tree, ...tree.repository('next-order') };
  const ready = fs.readFileSync(tree.record, 'utf8');
  assertRefused(launch(next, { setupElapsedSteps: [115_000] }), 'sandbox-setup-deferred', /ran out of time/);
  assert.deepEqual(takeCalls(tree), READY);
  assert.deepEqual(folders(next), []);
  assert.equal(fs.readFileSync(tree.record, 'utf8'), ready);
  assertStarted(next, launch(next), 'record');
});

test('waiting notices stay on stderr at 5, 30 and 60 seconds', WINDOWS, async (t) => {
  const tree = fixture(t);
  const second = { ...tree, ...tree.repository('waiting-order') };
  const notices = [5, 30, 60].map((seconds) =>
    `Waited at least ${seconds} seconds for the sandbox setup lock (limit 90 seconds). No run exists yet.\n`).join('');
  await withLaunches(async (start) => {
    const holder = start(tree, { holdRegistration: true });
    assert.equal(await holder.message, 'registering');
    const waiter = start(second, { setupElapsedSteps: [5_000, 25_000, 30_000] });
    let seen = '';
    const noticed = new Promise((resolve) => waiter.child.stderr.on('data', (chunk) => {
      seen += chunk;
      if (seen.includes(notices)) resolve(true);
    }));
    assert.equal(await Promise.race([noticed, waiter.done]), true);
    assert.deepEqual(folders(second), []);
    holder.child.send('proceed');
    const [firstResult, secondResult] = await Promise.all([holder.done, waiter.done]);
    assertStarted(tree, firstResult);
    assert.equal(secondResult.stderr, notices);
    const { runDir, status } = assertStarted(second, { ...secondResult, stderr: '' }, 'record');
    assert.equal(secondResult.stdout, [
      runLine(runDir, second.orderId, readJson(path.join(runDir, RUN_ID_FILE)).runId),
      startedLine({ agent: 'codex-build', slug: second.orderId, orderId: second.orderId, workerPid: status.runner_pid }),
      repeatHintLine(orderInputName('order id')),
      '',
    ].join('\n'));
  });
});

test('the launcher gives its own deadline to the order claim', WINDOWS, async (t) => {
  const tree = fixture(t);
  const release = await tryHoldSocket(orderClaimAddress(tree.project, tree.orderId));
  assert.equal(typeof release, 'function');
  try {
    // Without the deadline the claim waits its full 60 s and the 20 s launch timeout of the fixture ends it.
    const result = launch(tree, { startupBudgetMs: 0 });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
    assertAction(result.stderr, 'run-in-progress');
    assert.deepEqual(folders(tree), []);
  } finally {
    await release();
  }
  assertStarted(tree, launch(tree));
});

const supported = { skip: kernelLockStrategy() === null && 'kernel lock unavailable' };

test('an exhausted launch claim makes only one attempt at the held address', supported, async () => {
  const projectRunsRoot = makeTempTree('startup-claim-');
  const orderId = 'held-order';
  let queries = 0;
  const release = await tryHoldSocket(orderClaimAddress(projectRunsRoot, orderId), (...args) =>
    net.createServer(...args).on('connection', () => { queries += 1; }));
  assert.equal(typeof release, 'function');
  try {
    let attempts = 0;
    const claim = await acquireOrderClaim({
      projectRunsRoot, orderId, role: 'launcher', deadline: startStartupDeadline({ inheritedMs: 0 }),
      timing: { waitMs: 100, retryMs: 10, answerTimeoutMs: 100 },
      createServer(...args) {
        attempts += 1;
        return net.createServer(...args);
      },
    });
    assert.deepEqual(claim, { claimed: false, busy: true, holder: null });
    assert.equal(attempts, 1);
    assert.equal(queries, 0);
  } finally {
    await release();
  }
});

test('the launch transaction requires a wait from its caller', supported, async () => {
  const root = path.join(makeTempTree('startup-transaction-'), 'records');
  const unexpected = () => assert.fail('an invalid transaction must neither check nor admit');
  await assert.rejects(runSandboxSetupTransaction({
    setupKey: 'a'.repeat(64), modeKey: 'b'.repeat(64), codexHome: root, root,
    deadline: startStartupDeadline(), pauseMs: setupPauseMs,
  }, { check: unexpected, admit: unexpected }), { name: 'TypeError', message: /waitMs/ });
  assert.equal(fs.existsSync(root), false);
});
