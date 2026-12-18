/** Collects OW-098 D20 settlement facts from immutable registration, final evidence, and closer observations. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AGENTS } from '../agents.mjs';
import { readRecordFact } from '../meta/record-fact.mjs';
import { LIFECYCLE, OUTCOME_REASON } from '../meta/run-classification.mjs';
import { hasReadOnlyReport, isReportSha256, REPORT_FILE } from '../meta/report-publication.mjs';
import { END_CAUSE, GAP_REASON } from '../meta/run-settlement.mjs';
import { SETTLEMENT_VERSION_V2 } from '../meta/run-settlement-v2.mjs';
import { collectDeliveryFacts } from './delivery-facts.mjs';
import { isRecordedStatus, RECORDED_STATUS } from './recorded-statuses.mjs';

function outcomeFacts(metaFact, statusFact) {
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

function reportFact(runDir, agent, meta, outcome) {
  if (agent === 'codex-review') return artifactFact(runDir, AGENTS[agent].result);
  if (outcome === RECORDED_STATUS.OK && meta.agent === agent &&
      (agent === 'codex-arbiter' || hasReadOnlyReport(agent, meta.phase))) {
    // OW-142 D2 uses the verdict's read-back evidence so settlement does not re-read the report.
    if (meta.report_unavailable) return { path: REPORT_FILE, sha256: null, reason: GAP_REASON.not_proven };
    if (isReportSha256(meta.report_sha256)) return { path: REPORT_FILE, sha256: meta.report_sha256, reason: null };
  }
  return artifactFact(runDir, REPORT_FILE);
}

export function collectRunSettlementFacts(runDir, { registration, finishedAt, endCause, recoveryDecision }) {
  const {
    runId, orderId, phase, agent, repositoryIdentity, registeredAt, requestedModel, requestedModelSource,
  } = registration;
  const statusFact = readRecordFact(path.join(runDir, 'status.json'));
  const metaFact = readRecordFact(path.join(runDir, 'meta.json'));
  const outcome = outcomeFacts(metaFact, statusFact);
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
    ...outcome,
    endCause,
    endCauseReason: endCause === null ? GAP_REASON.not_proven : null,
    recoveryDecision,
    artifacts: {
      task: artifactFact(runDir, 'task.md'),
      report: reportFact(runDir, agent, metaFact.value, outcome.outcome),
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
