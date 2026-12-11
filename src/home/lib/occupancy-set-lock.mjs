/** Serializes occupancy store changes for an OS account. */
// D46 lock order: tree → set → live-run catalog.
// Callers must never hold the catalog lock when requesting the set lock.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { resolveOccupancyRoot } from './brand-home.mjs';
import { acquireKernelLock, kernelLockAddress, kernelLockStrategy } from './kernel-lock.mjs';

const LOCK_WAIT_MS = 1_000;
const LOCK_RETRY_MS = 25;

export function occupancySetLockDigest(root, { platform = process.platform } = {}) {
  if (typeof root !== 'string' || root.length === 0) {
    throw new TypeError('occupancy root must be a non-empty string');
  }

  let canonicalRoot;
  if (platform === 'win32') {
    canonicalRoot = path.win32.resolve(root).replaceAll('/', '\\').toLowerCase();
    if (!/^[a-z]:\\$/.test(canonicalRoot)) canonicalRoot = canonicalRoot.replace(/\\+$/, '');
  } else {
    canonicalRoot = path.posix.resolve(root);
  }

  return createHash('sha256').update(`llm-bridge/occupancy-set/v1\0${canonicalRoot}`).digest('hex');
}

export async function withOccupancySetLock(fn, {
  root = resolveOccupancyRoot(), acquireLock = acquireKernelLock, platform = process.platform, now = Date.now,
} = {}) {
  if (kernelLockStrategy(platform) === null) {
    return { held: false, reason: 'occupancy-set-lock-unsupported' };
  }

  const digest = occupancySetLockDigest(root, { platform });
  const address = kernelLockAddress('occupancy-set', digest, platform);
  const holder = { pid: process.pid, requestedAt: new Date(now()).toISOString() };

  let lock;
  try {
    lock = await acquireLock({
      address, holder, waitMs: LOCK_WAIT_MS, retryMs: LOCK_RETRY_MS,
      queryHolder: false, label: 'occupancy set lock',
    });
  } catch (error) {
    return { held: false, reason: 'occupancy-set-lock-error', detail: error.message };
  }
  if (!lock.held) return { held: false, reason: 'occupancy-set-lock-busy' };

  try {
    return { held: true, value: await fn() };
  } finally {
    await lock.release();
  }
}
