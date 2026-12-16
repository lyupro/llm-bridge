/** Serializes writer admission on a working tree. */
// D37 lock order: tree → occupancy set → live-run catalog.
// Readers never take this lock; keep slow probes and waits outside it.
import { parseJsonText } from './json-file.mjs';
import { acquireKernelLock, directoryDigest, kernelLockAddress, kernelLockStrategy } from './kernel-lock.mjs';

const LOCK_WAIT_MS = 1_000;
const LOCK_RETRY_MS = 25;
const HOLDER_ANSWER_TIMEOUT_MS = 100;

/** Returns the 64-hex occupancy record key, returns null for a missing root, and throws for a non-directory as directoryDigest does. */
export function writerTreeKey(treeRoot) {
  return directoryDigest(treeRoot, { suffix: 'writer-tree' });
}

function parseHolder(answer) {
  try {
    const holder = parseJsonText('writer-tree holder', answer);
    if (Number.isSafeInteger(holder?.pid) && holder.pid > 0 && typeof holder.requestedAt === 'string') {
      return holder;
    }
  } catch {
    // A holder reply is diagnostic only.
  }
  return null;
}

export async function withWriterTreeLock(treeRoot, fn, {
  platform = process.platform, acquireLock = acquireKernelLock, now = Date.now,
} = {}) {
  if (kernelLockStrategy(platform) === null) {
    // D38 keeps legacy writer admission on unsupported platforms pending OW-131.
    return { held: false, legacy: true, reason: 'writer-tree-lock-unsupported' };
  }

  const treeKey = writerTreeKey(treeRoot);
  if (treeKey === null) return { held: false, reason: 'writer-tree-missing' };

  const address = kernelLockAddress('writer-tree', treeKey, platform);
  const holder = { pid: process.pid, requestedAt: new Date(now()).toISOString() };
  let lock;
  try {
    lock = await acquireLock({
      address, holder, waitMs: LOCK_WAIT_MS, retryMs: LOCK_RETRY_MS,
      answerTimeoutMs: HOLDER_ANSWER_TIMEOUT_MS, parseAnswer: parseHolder,
      queryHolder: true, label: 'writer tree lock',
    });
  } catch (error) {
    return { held: false, reason: 'writer-tree-lock-error', detail: error?.message ?? String(error) };
  }
  if (!lock.held) return { held: false, reason: 'writer-tree-busy', holder: lock.holder };

  try {
    return { held: true, treeKey, value: await fn(treeKey) };
  } finally {
    await lock.release();
  }
}
