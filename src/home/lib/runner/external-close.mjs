/**
 * OW-098 D22 fences a proven-gone owner and 7.4h repairs interrupted settlements under the attempt gate.
 * OW-098 7.4g7b (D24) lets stop settle under its held gate without reacquiring or releasing it.
 */
import path from 'node:path';
import { readAttemptOwner } from '../meta/run-attempt-owner.mjs';
import { attemptOwnerDeparture } from '../meta/run-liveness.mjs';
import {
  buildSettlementIntentV1, INTENT_PROOF_KIND, SETTLEMENT_INTENT_VERSION,
} from '../meta/run-settlement-intent.mjs';
import { END_CAUSE, RECOVERY_DISPOSITION } from '../meta/run-settlement.mjs';
import { failureRecord, failureReply } from '../meta/run-state.mjs';
import { orderDiagnosticMessage } from '../order-diagnostics.mjs';
import {
  IDENTITY_ALIVE, IDENTITY_DEAD, IDENTITY_FOREIGN,
} from '../process-identity.mjs';
import { PUBLISH_CONFLICT } from '../publish-once.mjs';
import { tryAttemptGate } from './attempt-gate.mjs';
import { replaceAttemptOwner } from './attempt-owner.mjs';
import { decideAttemptMarker } from './run-attempt-close.mjs';
import { recordedRunId } from './run-settlement-seal.mjs';
import { applySettlementIntent } from './settlement-intent-apply.mjs';
import { publishSettlementIntent } from './settlement-intent.mjs';
import { repairSettlementUnderGate } from './settlement-repair.mjs';

// D24 adds a gate-mismatch outcome while the acquiring closer keeps its run-ID diagnostics.
const preserveRunIdOutcome = Symbol('preserveRunIdOutcome');

function unresolved(reason) {
  return Object.freeze({ outcome: 'unresolved', reason });
}

async function applyAndDeliver(runDir, gate, intent, deliverReply) {
  let reply;
  try {
    ({ reply } = applySettlementIntent(runDir, gate, intent));
  } catch (error) {
    return unresolved(`apply-${error.stage}`);
  }

  const result = { outcome: 'closed', intent, reply };
  try {
    await deliverReply?.(reply);
  } catch {
    result.delivery = 'failed';
  }
  return Object.freeze(result);
}

export async function closeMarkedAttemptExternally(runDir, {
  agent, reason, action, extraLines, deliverReply, now = () => new Date(),
  pid = process.pid, processStartedAt = performance.timeOrigin, identityOptions, gateOptions,
}) {
  let runId;
  try {
    runId = recordedRunId(runDir);
  } catch {
    return unresolved('run-id-unavailable');
  }

  const gate = await tryAttemptGate({ ...gateOptions, runDir, runId, role: 'closer' });
  if (gate.busy) return Object.freeze({ outcome: 'deferred' });
  if (gate.unsupported) return unresolved('gate-unsupported');

  try {
    return await settleMarkedAttemptUnderGate(runDir, gate, {
      agent, reason, action, extraLines, deliverReply, now, pid, processStartedAt, identityOptions,
      [preserveRunIdOutcome]: true,
    });
  } finally {
    await gate.release();
  }
}

export async function settleMarkedAttemptUnderGate(runDir, gate, options) {
  if (gate?.gated !== true || typeof gate.runDir !== 'string' || typeof runDir !== 'string' ||
      path.resolve(gate.runDir) !== path.resolve(runDir)) {
    return unresolved('gate-mismatch');
  }
  let runId;
  try {
    runId = recordedRunId(runDir);
  } catch {
    return unresolved(options?.[preserveRunIdOutcome] ? 'run-id-unavailable' : 'gate-mismatch');
  }
  if (gate.runId !== runId) {
    return unresolved(options?.[preserveRunIdOutcome] ? 'run-id-changed' : 'gate-mismatch');
  }
  const {
    agent, reason, action, extraLines, deliverReply, now = () => new Date(),
    pid = process.pid, processStartedAt = performance.timeOrigin, identityOptions,
  } = options;

  const { marker, registrationResult } = decideAttemptMarker(runDir);
  if (marker === 'absent') return unresolved('unmarked');
  if (marker !== 'marked' || registrationResult.registration.runId !== runId) {
    return unresolved('registration-unverified');
  }

  const repair = repairSettlementUnderGate(runDir, gate, { identityOptions });
  if (repair.outcome !== 'none') return repair;

  const current = readAttemptOwner(runDir);
  if (current.kind !== 'present') return unresolved(`owner-${current.kind}`);
  if (current.value.runId !== runId) return unresolved('owner-run-id-mismatch');

  const { owner, generation: ownerGeneration } = current.value;
  const identity = attemptOwnerDeparture(owner, identityOptions);
  if (identity === IDENTITY_ALIVE) return Object.freeze({ outcome: 'owner-alive' });
  if (identity !== IDENTITY_DEAD && identity !== IDENTITY_FOREIGN) return unresolved('identity-unverified');

  if (typeof agent !== 'string' || !agent.trim()) throw new TypeError('External close requires an agent');
  // OW-144 D1 spends recovery work only for a new verdict after the owner has departed.
  const resolvedReason = typeof reason === 'function' ? reason() : reason;
  if (typeof resolvedReason !== 'string' || !resolvedReason.trim()) throw new TypeError('External close requires a reason');
  const finishedAt = now().toISOString();
  const verdict = { ...failureRecord(runDir, agent, resolvedReason), finished_at: finishedAt };
  const actionRow = orderDiagnosticMessage('next-action', { variant: action });
  const nextGeneration = ownerGeneration + 1;
  const intent = buildSettlementIntentV1({
    version: SETTLEMENT_INTENT_VERSION,
    runId,
    ownerGeneration: nextGeneration,
    proof: {
      kind: INTENT_PROOF_KIND.owner_gone, ownerRole: owner.role, ownerPid: owner.pid, ownerGeneration, identity,
    },
    verdict,
    statusPatch: { state: 'failed', status: verdict.status, finished_at: finishedAt },
    close: {
      finishedAt,
      endCause: END_CAUSE.abandoned,
      endCauseReason: null,
      recoveryDecision: { disposition: RECOVERY_DISPOSITION.not_applicable, childRunId: null, reason: null },
      reply: failureReply(runDir, verdict, actionRow, extraLines),
    },
  });

  const { generation } = replaceAttemptOwner(runDir, gate, {
    owner: { role: 'closer', pid, processStartedAt }, handoff: null, updatedAt: finishedAt,
  });
  if (generation !== nextGeneration) throw new Error('Attempt owner generation does not match the close intent');

  try {
    const { outcome } = publishSettlementIntent(runDir, gate, intent);
    if (outcome === 'existing') return unresolved('intent-conflict');
  } catch (error) {
    if (error?.code === PUBLISH_CONFLICT) return unresolved('intent-conflict');
    throw error;
  }
  return await applyAndDeliver(runDir, gate, intent, deliverReply);
}
