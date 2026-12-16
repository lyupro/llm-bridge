/** Serializes Windows evidence renewal and bounds the wait for an existing renewer under OW-098 D51. */
import { acquireKernelLock, kernelLockAddress, queryKernelLock } from './kernel-lock.mjs';
import { occupancySetLockDigest } from './occupancy-set-lock.mjs';

// D51 budgets five seconds for inspection plus one second for set-lock acquisition and one for publication.
const WAIT_MS = 7_000;
const FIRST_PAUSE_MS = 25;
const MAX_PAUSE_MS = 250;
const QUERY_TIMEOUT_MS = 100;

function renewalAddress(root, platform) {
  if (typeof platform !== 'string' || platform.length === 0) {
    throw new TypeError('Expected an explicit occupancy platform');
  }
  return kernelLockAddress('occupancy-qualify', occupancySetLockDigest(root, { platform }), platform);
}

function lockError(detail) {
  return { ok: false, reason: 'occupancy-qualify-lock-error', detail };
}

export async function tryOccupancyQualifyLock({ root, platform, wallNow }) {
  try {
    const address = renewalAddress(root, platform);
    if (address === null) return { ok: false, reason: 'occupancy-qualify-lock-unsupported' };

    const lock = await acquireKernelLock({
      address,
      holder: { pid: process.pid, requestedAt: new Date(wallNow()).toISOString() },
      waitMs: 0,
      retry: false,
      queryHolder: false,
      label: 'occupancy qualify lock',
    });
    return lock.held
      ? { ok: true, release: lock.release }
      : { ok: false, reason: 'occupancy-qualify-lock-busy' };
  } catch {
    return lockError('acquire');
  }
}

export async function waitForOccupancyQualifyLock({ root, platform, monotonicNow, pause }) {
  try {
    const address = renewalAddress(root, platform);
    if (address === null) return { ok: false, reason: 'occupancy-qualify-lock-unsupported' };

    const deadline = monotonicNow() + WAIT_MS;
    let delay = FIRST_PAUSE_MS;
    for (let remaining = deadline - monotonicNow(); remaining > 0; remaining = deadline - monotonicNow()) {
      const { state } = await queryKernelLock({
        address, answerTimeoutMs: Math.min(QUERY_TIMEOUT_MS, remaining), parseAnswer: () => null,
      });
      const afterQuery = deadline - monotonicNow();
      if (afterQuery <= 0) break;
      if (state === 'free') return { ok: true };

      // D51 treats unknown as held and never gives a waiter renewal ownership.
      await pause(Math.min(delay, afterQuery));
      delay = Math.min(delay * 2, MAX_PAUSE_MS);
    }
    return { ok: false, reason: 'occupancy-qualify-lock-busy', detail: 'wait-timeout' };
  } catch {
    return lockError('wait');
  }
}
