import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import {
  STARTUP_TIMING, orderWaitMs, roomForSubprocess, setupPauseMs, setupWaitMs, startStartupDeadline,
} from '../../src/home/lib/runner/startup-timing.mjs';

test('OW-150 startup timing has fixed millisecond budgets and notice thresholds', () => {
  assert.deepEqual(STARTUP_TIMING, {
    deadlineMs: 115_000,
    launchSetupWaitMs: 90_000,
    launchReserveMs: 20_000,
    doctorSetupWaitMs: 55_000,
    doctorReserveMs: 32_000,
    purgeSetupWaitMs: 0,
    orderClaimWaitMs: 60_000,
    subprocessCleanupMs: 17_000,
    setupPauseMinMs: 300,
    setupPauseMaxMs: 500,
    waitingNoticesMs: [5_000, 30_000, 60_000],
  });
  assert.ok(Object.isFrozen(STARTUP_TIMING));
  assert.ok(Object.isFrozen(STARTUP_TIMING.waitingNoticesMs));
});

test('setup and order waits are clipped by the shared deadline and setup reserves', () => {
  let now = 123;
  const deadline = startStartupDeadline({ clock: () => now });
  assert.equal(setupWaitMs('launch', deadline), 90_000);
  assert.equal(setupWaitMs('doctor', deadline), 55_000);
  assert.equal(setupWaitMs('purge', deadline), 0);
  assert.equal(orderWaitMs(deadline), 60_000);
  assert.throws(() => setupWaitMs('constructor', deadline), TypeError);

  now += 60_000;
  assert.equal(deadline.elapsed(), 60_000);
  assert.equal(deadline.remaining(), 55_000);
  assert.equal(setupWaitMs('launch', deadline), 35_000);
  assert.equal(setupWaitMs('doctor', deadline), 23_000);
  assert.equal(orderWaitMs(deadline), 55_000);

  now += 23_000;
  assert.equal(setupWaitMs('doctor', deadline), 0);
  now += 12_000;
  assert.equal(setupWaitMs('launch', deadline), 0);
  assert.equal(setupWaitMs('doctor', deadline), 0);
  now += 21_000;
  assert.equal(deadline.elapsed(), 116_000);
  assert.equal(deadline.remaining(), 0);
  assert.equal(orderWaitMs(deadline), 0);
});

test('an inherited budget can shorten the deadline and must be a nonnegative finite number', () => {
  const clock = () => 0;
  assert.equal(startStartupDeadline({ inheritedMs: 19_500, clock }).remaining(), 19_500);
  assert.equal(startStartupDeadline({ inheritedMs: 0, clock }).remaining(), 0);
  assert.equal(startStartupDeadline({ inheritedMs: 120_000, clock }).remaining(), 115_000);
  for (const inheritedMs of [-1, NaN, Infinity, -Infinity, '1000', null, false]) {
    assert.throws(() => startStartupDeadline({ inheritedMs, clock }), TypeError);
  }
});

test('the default deadline clock is monotonic', (t) => {
  let now = 25.5;
  t.mock.method(performance, 'now', () => now);
  const wallClock = t.mock.method(Date, 'now', () => 0);
  const deadline = startStartupDeadline();
  now += 15.75;
  assert.equal(deadline.elapsed(), 15.75);
  assert.equal(deadline.remaining(), 114_984.25);
  assert.equal(wallClock.mock.callCount(), 0);
});

test('subprocess admission includes the full cleanup allowance', () => {
  let now = 0;
  const deadline = startStartupDeadline({ inheritedMs: 32_000, clock: () => now });
  assert.equal(roomForSubprocess(deadline, 15_000), true);
  now += 1;
  assert.equal(roomForSubprocess(deadline, 15_000), false);
});

test('six simultaneous starts with two cold modes fit the setup wait cap at measured maxima', () => {
  const coldChecksMs = 2 * 18_000;
  const earlierStarts = 6 - 1;
  const registrationAndHandoffMs = earlierStarts * (9_400 + 500);
  const setupWait = coldChecksMs + registrationAndHandoffMs;
  const deadline = startStartupDeadline({ clock: () => 0 });
  assert.equal(setupWait, 85_500);
  assert.ok(setupWait <= setupWaitMs('launch', deadline));
});

test('each setup pause uses a fresh uniform sample across the configured range', () => {
  const samples = [0, 0.25, 0.5, 0.75, 1];
  const random = () => samples.shift();
  assert.deepEqual(Array.from({ length: 5 }, () => setupPauseMs(random)), [300, 350, 400, 450, 500]);
  assert.deepEqual(samples, []);
});
