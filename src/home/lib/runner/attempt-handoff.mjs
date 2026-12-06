/** OW-098 D22 shares the attempt gate with external closers so a stale launcher or worker cannot reopen a fenced attempt. */
import { randomUUID } from 'node:crypto';
import { readAttemptOwner } from '../meta/run-attempt-owner.mjs';
import { readSettlementClose } from '../meta/run-settlement-close.mjs';
import { readSettlementIntent } from '../meta/run-settlement-intent.mjs';
import { acquireAttemptGate, requireHeldAttemptGate } from './attempt-gate.mjs';
import { replaceAttemptOwner } from './attempt-owner.mjs';

export const ATTEMPT_HANDOFF_REASONS = Object.freeze({
  fenced: 'fenced',
  gateTimeout: 'gate-timeout',
  gateUnsupported: 'gate-unsupported',
});

function ownerCredential({ runId, generation, owner: { role, pid, processStartedAt }, handoff }) {
  return Object.freeze({ runId, generation, role, pid, processStartedAt, handoffToken: handoff?.token ?? null });
}

function hasTerminalEvidence(runDir) {
  return readSettlementIntent(runDir).kind !== 'absent' || readSettlementClose(runDir).kind !== 'absent';
}

function issuanceFenceState(runDir, pid, processStartedAt) {
  const current = readAttemptOwner(runDir);
  if (current.kind === 'present') {
    // D22: a closer can die after taking ownership but before publishing its intent.
    const { owner } = current.value;
    if (owner.role !== 'launcher') return owner.role;
    if (owner.pid !== pid || owner.processStartedAt !== processStartedAt) return 'foreign-launcher';
  } else if (current.kind !== 'absent') {
    return current.kind;
  }
  return hasTerminalEvidence(runDir) ? 'terminal-evidence' : null;
}

export async function issueAttemptHandoff({
  runDir, runId, pid = process.pid, processStartedAt = performance.timeOrigin,
  now = () => new Date(), gateOptions = {},
}) {
  const gate = await acquireAttemptGate({ runDir, runId, role: 'launcher', ...gateOptions });
  if (gate.unsupported) return { issued: false, reason: ATTEMPT_HANDOFF_REASONS.gateUnsupported };
  if (gate.busy) return { issued: false, reason: ATTEMPT_HANDOFF_REASONS.gateTimeout, holder: gate.holder };

  try {
    const state = issuanceFenceState(runDir, pid, processStartedAt);
    if (state !== null) return { issued: false, reason: ATTEMPT_HANDOFF_REASONS.fenced, state };

    const token = randomUUID();
    const updatedAt = now().toISOString();
    const record = replaceAttemptOwner(runDir, gate, {
      owner: { role: 'launcher', pid, processStartedAt },
      handoff: { role: 'worker', token, issuedAt: updatedAt },
      updatedAt,
    });
    return { issued: true, token, generation: record.generation, credential: ownerCredential(record) };
  } finally {
    await gate.release();
  }
}

// D22: a spawn failure must fence its own pending token before publishing a refusal.
export function withdrawAttemptHandoff({ gate, credential }) {
  const fencedWithdrawal = { withdrawn: false, reason: ATTEMPT_HANDOFF_REASONS.fenced };
  const runDir = gate?.runDir;
  if (requireHeldAttemptGate(runDir, gate) !== credential.runId) return fencedWithdrawal;

  const current = readAttemptOwner(runDir);
  if (current.kind !== 'present') return fencedWithdrawal;
  const { runId, generation, owner, handoff } = current.value;
  if (runId !== credential.runId || generation !== credential.generation ||
      owner.role !== 'launcher' || credential.role !== owner.role ||
      owner.pid !== credential.pid || owner.processStartedAt !== credential.processStartedAt ||
      handoff === null || handoff.token !== credential.handoffToken) return fencedWithdrawal;

  const record = replaceAttemptOwner(runDir, gate, { owner, handoff: null, updatedAt: new Date().toISOString() });
  return { withdrawn: true, credential: ownerCredential(record) };
}

function fenced(state) {
  return { accepted: false, reason: ATTEMPT_HANDOFF_REASONS.fenced, state };
}

export async function acceptAttemptHandoff({
  runDir, runId, token, pid = process.pid, processStartedAt = performance.timeOrigin,
  now = () => new Date(), gateOptions = {},
}) {
  const gate = await acquireAttemptGate({ runDir, runId, role: 'worker', ...gateOptions });
  if (gate.unsupported) return { accepted: false, reason: ATTEMPT_HANDOFF_REASONS.gateUnsupported };
  if (gate.busy) return { accepted: false, reason: ATTEMPT_HANDOFF_REASONS.gateTimeout, holder: gate.holder };

  try {
    const current = readAttemptOwner(runDir);
    if (current.kind !== 'present') return fenced(current.kind);
    const { owner, handoff } = current.value;
    if (owner.role !== 'launcher') return fenced(owner.role);
    if (handoff === null) return fenced('no-handoff');
    if (handoff.token !== token) return fenced('token-mismatch');
    if (hasTerminalEvidence(runDir)) return fenced('terminal-evidence');

    const record = replaceAttemptOwner(runDir, gate, {
      owner: { role: 'worker', pid, processStartedAt },
      handoff: null,
      updatedAt: now().toISOString(),
    });
    return { accepted: true, generation: record.generation, credential: ownerCredential(record) };
  } finally {
    await gate.release();
  }
}
