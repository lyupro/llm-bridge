/** Checks qualification lock contention, wait outcomes and stable refusals for D51. */
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { tryOccupancyQualifyLock, waitForOccupancyQualifyLock } from '../src/home/lib/occupancy-qualify-lock.mjs';
import { withTempTree } from './temp-tree.mjs';

const HAS_KERNEL_LOCKS = process.platform === 'win32' || process.platform === 'linux';
const KERNEL_LOCKS_ONLY = { skip: HAS_KERNEL_LOCKS ? false : 'requires Windows or Linux kernel locks' };

test('D51 qualification locks refuse unsupported platforms and acquisition errors with stable reasons', async () => {
  const unsupported = { root: '/acquisition-test', platform: 'darwin' };
  const refusal = { ok: false, reason: 'occupancy-qualify-lock-unsupported' };
  assert.deepEqual(await tryOccupancyQualifyLock(unsupported), refusal);
  assert.deepEqual(await waitForOccupancyQualifyLock(unsupported), refusal);

  const invalidWallClock = { root: 'C:\\acquisition-test', platform: 'win32', wallNow: () => NaN };
  assert.deepEqual(await tryOccupancyQualifyLock(invalidWallClock), {
    ok: false, reason: 'occupancy-qualify-lock-error', detail: 'acquire',
  });
});

test('D51 lock acquisition makes one attempt without querying the holder', KERNEL_LOCKS_ONLY, (t) =>
  withTempTree('occupancy-qualify-lock-', async (root) => {
    const options = { root, platform: process.platform, wallNow: Date.now };
    const holder = await tryOccupancyQualifyLock(options);
    assert.ok(holder.ok, JSON.stringify(holder));
    let contender;
    try {
      const connect = t.mock.method(net, 'createConnection');
      const listen = t.mock.method(net.Server.prototype, 'listen');
      const alias = `${process.platform === 'win32' ? root.toUpperCase() : root}${path.sep}.`;
      contender = await tryOccupancyQualifyLock({ ...options, root: alias });
      assert.deepEqual(contender, { ok: false, reason: 'occupancy-qualify-lock-busy' });
      assert.equal(listen.mock.callCount(), 1);
      assert.equal(connect.mock.callCount(), 0);
    } finally {
      await contender?.release?.();
      await holder.release();
    }
  }));

test('D51 wait treats unknown as held and returns only once the real name is free', KERNEL_LOCKS_ONLY, (t) =>
  withTempTree('occupancy-qualify-wait-', async (root) => {
    const options = { root, platform: process.platform, wallNow: Date.now };
    const holder = await tryOccupancyQualifyLock(options);
    assert.ok(holder.ok, JSON.stringify(holder));
    const connect = net.createConnection;
    let queries = 0;
    let elapsed = 0;
    const delays = [];
    t.mock.method(net, 'createConnection', (...args) => {
      queries += 1;
      if (queries === 1) throw Object.assign(new Error('inaccessible'), { code: 'EACCES' });
      return connect(...args);
    });
    try {
      const waited = await waitForOccupancyQualifyLock({
        ...options,
        monotonicNow: () => elapsed,
        pause: async (delay) => {
          delays.push(delay);
          elapsed += delay;
          if (delays.length === 2) await holder.release();
        },
      });
      assert.deepEqual(waited, { ok: true });
      assert.deepEqual(delays, [25, 50]);
      assert.equal(queries, 3);
    } finally {
      await holder.release();
    }
  }));
