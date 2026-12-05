/** OW-098 D22 shares the attempt gate with external closers so a worker detached from a dead launcher cannot enter after the closer fences the attempt. */
import { randomUUID } from 'node:crypto';
import { readAttemptOwner } from '../meta/run-attempt-owner.mjs';
import { acquireAttemptGate } from './attempt-gate.mjs';
import { replaceAttemptOwner } from './attempt-owner.mjs';

export const ATTEMPT_HANDOFF_REASONS = Object.freeze({
  fenced: 'fenced',
  gateTimeout: 'gate-timeout',
  gateUnsupported: 'gate-unsupported',
});

export async function issueAttemptHandoff({
  runDir, runId, pid = process.pid, processStartedAt = performance.timeOrigin,
  now = () => new Date(), gateOptions = {},
}) {
  const gate = await acquireAttemptGate({ runDir, runId, role: 'launcher', ...gateOptions });
  if (gate.unsupported) return { issued: false, reason: ATTEMPT_HANDOFF_REASONS.gateUnsupported };
  if (gate.busy) return { issued: false, reason: ATTEMPT_HANDOFF_REASONS.gateTimeout, holder: gate.holder };

  try {
    const token = randomUUID();
    const updatedAt = now().toISOString();
    const { generation } = replaceAttemptOwner(runDir, gate, {
      owner: { role: 'launcher', pid, processStartedAt },
      handoff: { role: 'worker', token, issuedAt: updatedAt },
      updatedAt,
    });
    return { issued: true, token, generation };
  } finally {
    await gate.release();
  }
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

    const { generation } = replaceAttemptOwner(runDir, gate, {
      owner: { role: 'worker', pid, processStartedAt },
      handoff: null,
      updatedAt: now().toISOString(),
    });
    return { accepted: true, generation };
  } finally {
    await gate.release();
  }
}
