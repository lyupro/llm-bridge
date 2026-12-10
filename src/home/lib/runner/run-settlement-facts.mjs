/** Collects OW-098 D20 settlement facts from immutable registration, final evidence, and closer observations. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AGENTS } from '../agents.mjs';
import { readRecordFact } from '../meta/record-fact.mjs';
import { LIFECYCLE, OUTCOME_REASON } from '../meta/run-classification.mjs';
import { END_CAUSE, GAP_REASON } from '../meta/run-settlement.mjs';
import { SETTLEMENT_VERSION_V2 } from '../meta/run-settlement-v2.mjs';
import { collectDeliveryFacts } from './delivery-facts.mjs';
import { isRecordedStatus } from './recorded-statuses.mjs';

function outcomeFacts(runDir, statusFact) {
  const metaFact = readRecordFact(path.join(runDir, 'meta.json'));
  if (metaFact.kind !== 'present') return { outcome: null, outcomeReason: metaFact.kind };

  const outcome = metaFact.value.status;
  if (!isRecordedStatus(outcome)) return { outcome: null, outcomeReason: OUTCOME_REASON.UNRECOGNIZED };

  if (statusFact.kind === 'present' && Object.hasOwn(statusFact.value, 'status') && statusFact.value.status !== outcome) {
    return { outcome: null, outcomeReason: OUTCOME_REASON.CONFLICT };
  }
  return { outcome, outcomeReason: null };
}

function artifactFact(runDir, file) {
  let bytes;
  try {
    bytes = fs.readFileSync(path.join(runDir, file));
  } catch (error) {
    const reason = error.code === 'ENOENT' || error.code === 'ENOTDIR' ? GAP_REASON.absent : GAP_REASON.unreadable;
    return { path: file, sha256: null, reason };
  }
  return { path: file, sha256: createHash('sha256').update(bytes).digest('hex'), reason: null };
}

export function collectRunSettlementFacts(runDir, { registration, finishedAt, endCause, recoveryDecision }) {
  const {
    runId, orderId, phase, agent, repositoryIdentity, registeredAt, requestedModel, requestedModelSource,
  } = registration;
  const statusFact = readRecordFact(path.join(runDir, 'status.json'));
  const { delivery, rejected, threadUnreadable } = collectDeliveryFacts(runDir, {
    registration,
    continuation: typeof statusFact.value?.resumed_from === 'string' && statusFact.value.resumed_from.trim() !== '',
    preStartRefused: endCause === END_CAUSE.pre_start_refusal,
  });

  return {
    version: SETTLEMENT_VERSION_V2,
    runId,
    orderId,
    phase,
    agent,
    repositoryIdentity,
    registeredAt,
    finishedAt,
    lifecycle: LIFECYCLE.TERMINAL,
    ...outcomeFacts(runDir, statusFact),
    endCause,
    endCauseReason: endCause === null ? GAP_REASON.not_proven : null,
    recoveryDecision,
    artifacts: {
      task: artifactFact(runDir, 'task.md'),
      report: artifactFact(runDir, agent === 'codex-review' ? AGENTS[agent].result : 'report.md'),
    },
    delivery,
    model: {
      served: null,
      servedSource: null,
      servedReason: GAP_REASON.not_reported,
      requested: requestedModel,
      requestedSource: requestedModel === null ? null : requestedModelSource,
    },
    ...(rejected.length || threadUnreadable ? { deliveryDiagnostics: { rejected, threadUnreadable } } : {}),
  };
}
