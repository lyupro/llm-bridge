/** Decides whether the runner's crash handler may write for a marked attempt and under which held gate. */
import path from 'node:path';
import { readJson } from '../meta/paths.mjs';
import {
  acquireTerminalAuthority, evidenceDenial, liveTerminalAuthority, terminalAuthorityInProgress,
  TERMINAL_AUTHORITY_REASONS,
} from './attempt-authority.mjs';
import { acquireAttemptGate } from './attempt-gate.mjs';
import { EXIT } from './exit-codes.mjs';
import { decideAttemptMarker } from './run-attempt-close.mjs';
import { attemptCredentialFor } from './run-context.mjs';

const CRASH_AUTHORITY_DEPS = {
  acquireTerminalAuthority, evidenceDenial, liveTerminalAuthority, terminalAuthorityInProgress,
  acquireAttemptGate, decideAttemptMarker, attemptCredentialFor,
};

const denied = (reason) => ({ kind: 'denied', reason });

function crashEvidenceDenial(runDir, credential, checkEvidence) {
  const reason = checkEvidence(runDir, credential);
  // OW-098 7.4g5e: ownership and intent were checked first, so this owner's frozen reply can be replayed.
  return reason === TERMINAL_AUTHORITY_REASONS.closePresent ? null : reason;
}

async function reacquireForCrashReplay(runDir, credential, deps) {
  // Normal authority released the gate on close-present. Recheck under the new gate before replaying.
  const gate = await deps.acquireAttemptGate({ runDir, runId: credential.runId, role: credential.role });
  if (gate.unsupported) return denied(TERMINAL_AUTHORITY_REASONS.gateUnsupported);
  if (gate.busy) return denied(TERMINAL_AUTHORITY_REASONS.gateTimeout);

  let reason = TERMINAL_AUTHORITY_REASONS.authorityError;
  try {
    reason = crashEvidenceDenial(runDir, credential, deps.evidenceDenial);
    if (reason !== null) return denied(reason);
    return { kind: 'authorized', gate, release: gate.release, borrowed: false, replayCredential: credential };
  } finally {
    if (reason !== null) await gate.release();
  }
}

export async function crashAuthority(runDir, deps = CRASH_AUTHORITY_DEPS) {
  try {
    const { marker } = deps.decideAttemptMarker(runDir);
    if (marker === 'absent') return { kind: 'unmarked' };
    if (marker !== 'marked') return denied('marker-integrity');

    const held = deps.liveTerminalAuthority(runDir);
    if (held) {
      let reason = TERMINAL_AUTHORITY_REASONS.authorityError;
      try {
        reason = crashEvidenceDenial(runDir, held.credential, deps.evidenceDenial);
      } finally {
        if (reason !== null) await held.release();
      }
      if (reason !== null) return denied(reason);
      return { kind: 'authorized', gate: held.gate, release: held.release, borrowed: true };
    }

    // D22 risk r4: a pending acquisition or release must never turn into a wait on our own gate.
    if (deps.terminalAuthorityInProgress(runDir)) return denied(TERMINAL_AUTHORITY_REASONS.alreadyHeld);
    const credential = deps.attemptCredentialFor(runDir);
    if (credential === null) return denied('missing-credential');
    const authority = await deps.acquireTerminalAuthority({ runDir, credential });
    if (authority.reason === TERMINAL_AUTHORITY_REASONS.closePresent) {
      return await reacquireForCrashReplay(runDir, credential, deps);
    }
    if (!authority.authorized) return denied(authority.reason);
    return { kind: 'authorized', gate: authority.gate, release: authority.release, borrowed: false };
  } catch {
    return denied(TERMINAL_AUTHORITY_REASONS.authorityError);
  }
}

export async function publishMarkedCrash(runDir, publish, diagnose) {
  const authority = await crashAuthority(runDir);
  if (authority.kind !== 'authorized') {
    diagnose(authority.reason ?? 'marker-changed');
    return EXIT.FAIL;
  }
  let reason;
  try {
    try {
      // The normal path may have resumed and started releasing the gate while the handler awaited.
      const live = liveTerminalAuthority(runDir);
      const credential = authority.replayCredential ?? (live?.gate === authority.gate ? live.credential : null);
      reason = credential !== null
        ? evidenceDenial(runDir, credential)
        : TERMINAL_AUTHORITY_REASONS.authorityError;
      // OW-098 7.4g5e: a close permits replay of a recorded verdict, so an orphan close must never start a fresh FAIL.
      if (reason === TERMINAL_AUTHORITY_REASONS.closePresent &&
          typeof readJson(path.join(runDir, 'meta.json'))?.status === 'string') reason = null;
      if (reason === null) return publish(authority.gate);
    } finally {
      await authority.release();
    }
  } catch {
    reason ??= TERMINAL_AUTHORITY_REASONS.authorityError;
  }
  diagnose(reason);
  return EXIT.FAIL;
}
