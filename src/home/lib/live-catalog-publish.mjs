/** Applies one change to a runs root's live catalog under the root lock. */
import path from 'node:path';
import { writeRunJsonAtomic } from './atomic-json.mjs';
import { readJsonFileSync } from './json-file.mjs';
import { acquireKernelLock, directoryDigest, kernelLockAddress, kernelLockStrategy } from './kernel-lock.mjs';
import { readLiveCatalogActivation, SNAPSHOT_FILE, validateLiveCatalogSnapshot } from './live-catalog.mjs';
import { enrollEntry, withdrawEntry } from './live-catalog-writer.mjs';

const LOCK_WAIT_MS = 1_000;
const LOCK_RETRY_MS = 25;

export async function applyLiveCatalogChange(root, change, { acquireLock = acquireKernelLock, now = Date.now } = {}) {
  if (!kernelLockStrategy(process.platform)) {
    return { applied: false, reason: `Live catalog root lock is unsupported on ${process.platform}` };
  }
  const digest = directoryDigest(root);
  if (digest === null) return { applied: false, coverage: 'legacy' };
  const address = kernelLockAddress('live-catalog', digest, process.platform);
  const holder = { pid: process.pid, requestedAt: new Date(now()).toISOString() };

  let lock;
  try {
    lock = await acquireLock({
      address, holder, waitMs: LOCK_WAIT_MS, retryMs: LOCK_RETRY_MS,
      queryHolder: false, label: 'live catalog root lock',
    });
  } catch (error) {
    return { applied: false, reason: `Could not acquire live catalog root lock: ${error.message}` };
  }
  if (!lock.held) return { applied: false, reason: 'Timed out waiting for live catalog root lock' };

  try {
    // OW-116 Q4 requires both reads under the lock so a waiter sees the latest published generation.
    const activation = readLiveCatalogActivation(root);
    if (activation.coverage !== 'catalog') return { applied: false, ...activation };

    const file = path.join(root, SNAPSHOT_FILE);
    let snapshot;
    try {
      snapshot = readJsonFileSync(file);
    } catch (error) {
      const reason = error.code === 'ENOENT' ? 'catalog snapshot is missing' : error.message;
      return { applied: false, coverage: 'unknown', reason };
    }
    const validated = validateLiveCatalogSnapshot(snapshot, activation.generation);
    if (validated.coverage === 'unknown') return { applied: false, ...validated };

    let result;
    switch (change.kind) {
      case 'enroll':
        result = enrollEntry(snapshot, change);
        break;
      case 'withdraw':
        result = withdrawEntry(snapshot, change);
        break;
      default:
        throw new TypeError(`Unsupported live catalog change kind: ${change.kind}`);
    }
    if (result.changed) writeRunJsonAtomic(file, result.snapshot);
    return { applied: true, changed: result.changed };
  } finally {
    await lock.release();
  }
}
