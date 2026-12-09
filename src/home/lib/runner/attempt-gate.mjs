/**
 * OW-098 D22 requires a per-attempt lock before the first terminal write to serialize closers
 * because a replacing write puts the verdict in meta.json before the one-shot close record.
 * OW-098 7.4j uses the same UUID gate before registration publishes the ID.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseJsonText } from '../json-file.mjs';
import { tryHoldFileLock } from '../kernel-file-lock.mjs';
import { acquireKernelLock, attemptLockTarget, directoryDigest } from '../kernel-lock.mjs';
import { isRunId, RUN_ID_FILE } from './run-id.mjs';
import { recordedRunId } from './run-settlement-seal.mjs';

// D22 gate holders do short terminal work, and a waiter must refuse on timeout.
export const ATTEMPT_GATE_TIMING = Object.freeze({ waitMs: 30_000, retryMs: 100, answerTimeoutMs: 1_000 });
export const ATTEMPT_GATE_ROLES = Object.freeze(['launcher', 'worker', 'closer', 'stop']);
const VERIFIED_ATTEMPT_GATE_PLATFORMS = new Set(['win32', 'linux']);

// D28 requires a real Mac check on the recorded Node version and run volume: same- and cross-process
// contention, reacquisition after a hard kill with a live child, stable file identity, and no-replace publication.
export function isAttemptGatePlatformVerified(platform) {
  return VERIFIED_ATTEMPT_GATE_PLATFORMS.has(platform);
}

function refusal(reason) {
  return Object.assign(new Error(`Attempt gate refused: ${reason}`), { code: 'EATTEMPTGATE' });
}

function requireHeldGateForDirectory(runDir, gate) {
  if (gate?.gated !== true) throw refusal('a held attempt gate is required');
  if (typeof gate.runDir !== 'string' || typeof runDir !== 'string' ||
      path.resolve(gate.runDir) !== path.resolve(runDir)) {
    throw refusal('gate directory does not match the run directory');
  }
}

export function requireHeldAttemptGate(runDir, gate) {
  requireHeldGateForDirectory(runDir, gate);

  let runId;
  try {
    runId = recordedRunId(runDir);
  } catch (error) {
    throw refusal(error.message);
  }
  if (gate.runId !== runId) throw refusal('gate run ID does not match the recorded run ID');
  return runId;
}

export function requireHeldUnpublishedAttemptGate(runDir, gate, runId) {
  requireHeldGateForDirectory(runDir, gate);
  if (!isRunId(runId)) throw refusal('a valid unpublished run ID is required');
  if (gate.runId !== runId) throw refusal('gate run ID does not match the unpublished run ID');

  // OW-098 7.4j reserves initialization for an empty UUID path, including when a link target is missing.
  let entry;
  try {
    entry = fs.lstatSync(path.join(runDir, RUN_ID_FILE), { throwIfNoEntry: false });
  } catch (error) {
    throw refusal(error.message);
  }
  if (entry) throw refusal('run-id.json already exists');
  return runId;
}

function resolveAttemptGateTarget(runDir, runId, platform) {
  if (!isRunId(runId)) throw new TypeError('attempt gate requires a modern runId');
  const digest = directoryDigest(runDir, { suffix: runId });
  if (digest === null) throw new Error(`attempt gate could not find run directory ${runDir}`);
  return attemptLockTarget(runDir, digest, platform);
}

export function attemptGateAddress(runDir, runId, platform = process.platform) {
  const target = resolveAttemptGateTarget(runDir, runId, platform);
  if (!isAttemptGatePlatformVerified(platform)) return null;
  return target?.strategy === 'file' ? target.path : target;
}

async function acquireFileAttemptLock(lockPath, { waitMs, retryMs }, tryOnce, fileLock) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const release = tryHoldFileLock(lockPath, fileLock);
    if (release !== 'in-use') return { held: true, release };
    const remaining = deadline - Date.now();
    if (tryOnce || remaining <= 0) return { held: false, holder: null };
    await new Promise((resolve) => setTimeout(resolve, Math.min(retryMs, remaining)));
  }
}

async function requestAttemptGate({
  runDir, runId, role, platform = process.platform, timing = ATTEMPT_GATE_TIMING, createServer,
  isVerifiedPlatform = isAttemptGatePlatformVerified, fileLock,
}, tryOnce) {
  if (!ATTEMPT_GATE_ROLES.includes(role)) throw new TypeError('unknown attempt gate role');
  const target = resolveAttemptGateTarget(runDir, runId, platform);
  if (!isVerifiedPlatform(platform) || target === null) {
    return { gated: false, unsupported: true, release: async () => {} };
  }
  const result = target.strategy === 'file'
    ? await acquireFileAttemptLock(target.path, timing, tryOnce, fileLock)
    : await acquireKernelLock({
      address: target, holder: { pid: process.pid, role, runId, token: randomUUID() }, ...timing,
      parseAnswer: parseAttemptGateHolder, label: 'attempt gate', createServer, queryHolder: !tryOnce, retry: !tryOnce,
    });
  if (result.held) return { gated: true, runDir, runId, release: result.release };
  const busy = { gated: false, busy: true };
  return tryOnce ? busy : { ...busy, holder: result.holder };
}

export async function acquireAttemptGate(options) {
  return requestAttemptGate(options, false);
}

// D22 external closers defer on contention, so they make one acquisition attempt without a holder query.
export function tryAttemptGate(options) {
  return requestAttemptGate(options, true);
}

// A holder answer diagnoses contention and grants no authority under D22.
export function parseAttemptGateHolder(line) {
  try {
    const holder = parseJsonText('<attempt gate holder>', line);
    if (holder === null || typeof holder !== 'object') return null;
    if (!Number.isInteger(holder.pid) || holder.pid <= 0) return null;
    if (!ATTEMPT_GATE_ROLES.includes(holder.role)) return null;
    for (const key of ['runId', 'token', 'acquiredAt']) {
      if (typeof holder[key] !== 'string' || holder[key].length === 0) return null;
    }
    return holder;
  } catch {
    return null;
  }
}
