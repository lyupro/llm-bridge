/** Collects OW-098 D20 settlement facts from immutable registration, final evidence, and closer observations. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AGENTS } from '../agents.mjs';
import { readRecordFact } from '../meta/record-fact.mjs';
import { LIFECYCLE, OUTCOME_REASON } from '../meta/run-classification.mjs';
import { GAP_REASON, SETTLEMENT_VERSION } from '../meta/run-settlement.mjs';
import { isRecordedStatus } from './recorded-statuses.mjs';

function outcomeFacts(runDir) {
  const metaFact = readRecordFact(path.join(runDir, 'meta.json'));
  if (metaFact.kind !== 'present') return { outcome: null, outcomeReason: metaFact.kind };

  const outcome = metaFact.value.status;
  if (!isRecordedStatus(outcome)) return { outcome: null, outcomeReason: OUTCOME_REASON.UNRECOGNIZED };

  const statusFact = readRecordFact(path.join(runDir, 'status.json'));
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

  return {
    version: SETTLEMENT_VERSION,
    runId,
    orderId,
    phase,
    agent,
    repositoryIdentity,
    registeredAt,
    finishedAt,
    lifecycle: LIFECYCLE.TERMINAL,
    ...outcomeFacts(runDir),
    endCause,
    endCauseReason: endCause === null ? GAP_REASON.not_proven : null,
    recoveryDecision,
    artifacts: {
      task: artifactFact(runDir, 'task.md'),
      report: artifactFact(runDir, agent === 'codex-review' ? AGENTS[agent].result : 'report.md'),
    },
    delivery: {
      stdinSha256: null,
      taskBodySha256: null,
      bodyIncludedAndWriteCompleted: null,
      resumedFromRunId: null,
      reason: GAP_REASON.not_captured,
    },
    model: {
      served: null,
      servedSource: null,
      servedReason: GAP_REASON.not_reported,
      requested: requestedModel,
      requestedSource: requestedModel === null ? null : requestedModelSource,
    },
  };
}
