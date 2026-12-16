/** Holds the kernel lock on a writing worker's tree for the worker's lifetime. */
// D50: a restore or sync client can roll back the file that records occupancy.
// The kernel lock survives that rollback and disappears with its holder.
import { parseJsonText } from './json-file.mjs';
import { acquireKernelLock, kernelLockAddress, kernelLockStrategy, queryKernelLock } from './kernel-lock.mjs';
import { writerTreeKey } from './writer-tree-lock.mjs';

const LOCK_WAIT_MS = 5_000;
const LOCK_RETRY_MS = 25;
const HOLDER_ANSWER_TIMEOUT_MS = 100;
// D38 keeps legacy writer admission on unsupported platforms pending OW-131.
const UNSUPPORTED_REASON = 'writer-live-lock-unsupported';

function parseHolder(answer) {
  try {
    const holder = parseJsonText('writer-live holder', answer);
    if (Number.isSafeInteger(holder?.pid) && holder.pid > 0 && typeof holder.requestedAt === 'string') {
      return holder;
    }
  } catch {
    // A holder reply is diagnostic only.
  }
  return null;
}

export async function holdWriterLiveLock(treeRoot, {
  platform = process.platform, acquireLock = acquireKernelLock, now = Date.now,
} = {}) {
  if (kernelLockStrategy(platform) === null) {
    return { held: false, legacy: true, reason: UNSUPPORTED_REASON };
  }

  const treeKey = writerTreeKey(treeRoot);
  if (treeKey === null) return { held: false, reason: 'writer-tree-missing' };

  const address = kernelLockAddress('writer-live', treeKey, platform);
  const holder = { pid: process.pid, requestedAt: new Date(now()).toISOString() };
  let lock;
  try {
    lock = await acquireLock({
      address, holder, waitMs: LOCK_WAIT_MS, retryMs: LOCK_RETRY_MS,
      answerTimeoutMs: HOLDER_ANSWER_TIMEOUT_MS, parseAnswer: parseHolder,
      queryHolder: true, label: 'writer live lock',
    });
  } catch (error) {
    return { held: false, reason: 'writer-live-lock-error', detail: error?.message ?? String(error) };
  }
  if (!lock.held) return { held: false, reason: 'writer-live-busy', holder: lock.holder };
  return { held: true, treeKey, release: lock.release };
}

export async function queryWriterLive(treeRoot, {
  platform = process.platform, queryLock = queryKernelLock,
} = {}) {
  if (kernelLockStrategy(platform) === null) {
    return { state: 'legacy', reason: UNSUPPORTED_REASON };
  }

  try {
    const treeKey = writerTreeKey(treeRoot);
    if (treeKey === null) {
      return { state: 'unknown', reason: 'writer-tree-missing', detail: `Working tree does not exist: ${treeRoot}` };
    }

    const result = await queryLock({
      address: kernelLockAddress('writer-live', treeKey, platform),
      answerTimeoutMs: HOLDER_ANSWER_TIMEOUT_MS,
      parseAnswer: parseHolder,
    });
    if (result.state === 'held') return { state: 'live', holder: result.holder };
    if (result.state === 'free') return { state: 'free' };
    return { state: 'unknown', reason: 'writer-live-lock-error', detail: result.detail };
  } catch (error) {
    return { state: 'unknown', reason: 'writer-live-lock-error', detail: error?.message ?? String(error) };
  }
}
