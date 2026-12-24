import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { acquireKernelLock } from '../src/home/lib/kernel-lock.mjs';

function fakeLock(t, { succeedsOnAttempt } = {}) {
  let elapsed = 0;
  let wall = 100_000;
  const pauses = [];
  const attempts = [];
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.method(globalThis, 'setTimeout', (callback, milliseconds) => {
    pauses.push(milliseconds);
    elapsed += milliseconds;
    wall += pauses.length % 2 ? 10_000 : -20_000;
    queueMicrotask(callback);
  });
  const createServer = (onConnection) => {
    const server = new EventEmitter();
    server.listen = () => {
      if (onConnection) attempts.push(elapsed);
      queueMicrotask(() => {
        if (onConnection && attempts.length === succeedsOnAttempt) server.emit('listening');
        else server.emit('error', Object.assign(new Error('busy'), { code: 'EADDRINUSE' }));
      });
    };
    server.close = (callback) => callback();
    server.unref = () => {};
    return server;
  };
  const acquire = (options) => acquireKernelLock({
    address: 'fake-address', holder: { token: 'test-holder' }, queryHolder: false,
    retryMs: 25, label: 'setup lock', createServer, ...options,
  });
  return { acquire, pauses, attempts };
}

test('custom pauses use monotonic elapsed time, stop at the deadline, and tolerate notice errors', async (t) => {
  const { acquire, attempts, pauses } = fakeLock(t);
  const requestedPauses = [310.25, 490.25, 400];
  const notices = [];
  const result = await acquire({
    waitMs: 900.75,
    maxRetryMs: 50,
    pauseMs: () => {
      assert.equal(attempts.length, pauses.length + 1);
      return requestedPauses.shift();
    },
    onWaiting: (elapsed) => {
      notices.push(elapsed);
      if (notices.length === 2) throw new Error('notice unavailable');
    },
  });

  assert.deepEqual(result, { held: false, holder: null, waitedMs: 901 });
  assert.deepEqual(attempts, [0, 310.25, 800.5]);
  assert.deepEqual(notices, attempts);
  assert.deepEqual(pauses, [310.25, 490.25, 100.25]);
  assert.deepEqual(requestedPauses, []);
});

test('a custom-pause acquisition returns rounded elapsed time on success', async (t) => {
  const { acquire, attempts, pauses } = fakeLock(t, { succeedsOnAttempt: 2 });
  const result = await acquire({ waitMs: 1_000, pauseMs: () => 325.75 });
  assert.equal(result.held, true);
  assert.equal(result.waitedMs, 326);
  assert.deepEqual(pauses, [325.75]);
  assert.deepEqual(attempts, [0, 325.75]);
  await result.release();
});

test('a zero budget makes one immediate attempt and schedules no pause or notice', async (t) => {
  const { acquire, attempts, pauses } = fakeLock(t);
  const onWaiting = t.mock.fn();
  const result = await acquire({
    waitMs: 0,
    pauseMs: () => assert.fail('requested a pause'),
    onWaiting,
  });
  assert.deepEqual(result, { held: false, holder: null, waitedMs: 0 });
  assert.deepEqual(attempts, [0]);
  assert.deepEqual(pauses, []);
  assert.equal(onWaiting.mock.callCount(), 0);
});

test('notices alone preserve legacy pauses and omit waitedMs on refusal', async (t) => {
  const { acquire, attempts, pauses } = fakeLock(t);
  const notices = [];
  const result = await acquire({ waitMs: 50, onWaiting: (elapsed) => notices.push(elapsed) });
  assert.deepEqual(result, { held: false, holder: null });
  assert.deepEqual(notices, [0]);
  assert.deepEqual(pauses, [25]);
  assert.deepEqual(attempts, [0, 25]);
});

test('success without custom pauses omits waitedMs', async (t) => {
  const { acquire, attempts, pauses } = fakeLock(t, { succeedsOnAttempt: 1 });
  const result = await acquire({ waitMs: 0 });
  assert.deepEqual(Object.keys(result).sort(), ['held', 'release']);
  assert.equal(result.held, true);
  assert.deepEqual(attempts, [0]);
  assert.deepEqual(pauses, []);
  await result.release();
});
