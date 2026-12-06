/** Grants the held attempt gate for terminal writes while the recorded owner still matches the process credential. */
import path from 'node:path';
import { readAttemptOwner } from '../meta/run-attempt-owner.mjs';
import { readSettlementClose } from '../meta/run-settlement-close.mjs';
import { readSettlementIntent } from '../meta/run-settlement-intent.mjs';
import { acquireAttemptGate } from './attempt-gate.mjs';
import { isRunId } from './run-id.mjs';
import { recordedRunId } from './run-settlement-seal.mjs';

export const TERMINAL_AUTHORITY_REASONS = Object.freeze({
  gateTimeout: 'gate-timeout',
  gateUnsupported: 'gate-unsupported',
  alreadyHeld: 'already-held',
  runIdMismatch: 'run-id-mismatch',
  ownerMissing: 'owner-missing',
  ownerMismatch: 'owner-mismatch',
  handoffMismatch: 'handoff-mismatch',
  intentPresent: 'intent-present',
  closePresent: 'close-present',
  evidenceUnreadable: 'evidence-unreadable',
  authorityError: 'authority-error',
});

const reasons = TERMINAL_AUTHORITY_REASONS;
// D22 advisor risk r4: reserve the directory through acquisition and release to avoid waiting on our own gate.
const authorities = new Map();

function checkedCredential(credential) {
  if (credential === null || typeof credential !== 'object' || Array.isArray(credential)) {
    throw new TypeError('Terminal authority requires an owner credential');
  }
  const { runId, generation, role, pid, processStartedAt, handoffToken } = credential;
  if (!isRunId(runId) || !Number.isInteger(generation) || generation < 1 ||
      (role !== 'launcher' && role !== 'worker') ||
      !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff ||
      !Number.isFinite(processStartedAt) || processStartedAt <= 0 ||
      (handoffToken !== null && (role !== 'launcher' || !isRunId(handoffToken)))) {
    throw new TypeError('Invalid terminal authority owner credential');
  }
  // Keep the validated fields stable across the wait for the kernel gate.
  return Object.isFrozen(credential) ? credential : Object.freeze({
    runId, generation, role, pid, processStartedAt, handoffToken,
  });
}

export function evidenceDenial(runDir, credential) {
  let runId;
  try {
    runId = recordedRunId(runDir);
  } catch {
    return reasons.evidenceUnreadable;
  }
  if (runId !== credential.runId) return reasons.runIdMismatch;

  const current = readAttemptOwner(runDir);
  if (current.kind === 'absent') return reasons.ownerMissing;
  if (current.kind !== 'present') return reasons.evidenceUnreadable;
  const { runId: ownerRunId, generation, owner, handoff } = current.value;
  if (ownerRunId !== runId || generation !== credential.generation || owner.role !== credential.role ||
      owner.pid !== credential.pid || owner.processStartedAt !== credential.processStartedAt) {
    return reasons.ownerMismatch;
  }
  if ((handoff?.token ?? null) !== credential.handoffToken) return reasons.handoffMismatch;

  const intent = readSettlementIntent(runDir);
  if (intent.kind === 'present') return reasons.intentPresent;
  if (intent.kind !== 'absent') return reasons.evidenceUnreadable;
  const close = readSettlementClose(runDir);
  if (close.kind === 'present') return reasons.closePresent;
  if (close.kind !== 'absent') return reasons.evidenceUnreadable;
  return null;
}

export async function acquireTerminalAuthority({ runDir, credential, gateOptions = {} }) {
  credential = checkedCredential(credential);
  const directory = path.resolve(runDir);
  if (authorities.has(directory)) return { authorized: false, reason: reasons.alreadyHeld };
  authorities.set(directory, null);

  let gate;
  let reason;
  try {
    gate = await acquireAttemptGate({ ...gateOptions, runDir: directory, runId: credential.runId, role: credential.role });
    if (gate.unsupported) reason = reasons.gateUnsupported;
    else if (gate.busy) reason = reasons.gateTimeout;
    else reason = evidenceDenial(directory, credential);
  } catch {
    reason = reasons.authorityError;
  }
  if (reason !== null) {
    try {
      await gate?.release?.();
    } catch {
      reason = reasons.authorityError;
    } finally {
      authorities.delete(directory);
    }
    return { authorized: false, reason };
  }

  let releasePromise;
  const release = () => {
    if (!releasePromise) {
      authorities.set(directory, null);
      releasePromise = gate.release().finally(() => authorities.delete(directory));
    }
    return releasePromise;
  };
  const authority = { authorized: true, gate, credential, release };
  authorities.set(directory, authority);
  return authority;
}

export function liveTerminalAuthority(runDir) {
  return authorities.get(path.resolve(runDir)) ?? null;
}

export function terminalAuthorityInProgress(runDir) {
  return authorities.get(path.resolve(runDir)) === null;
}
