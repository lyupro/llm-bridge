/** Projects the shared published settlement and fallback attempt evidence for run rows under OW-098 D35. */
import path from 'node:path';
import { readPublishedSettlement } from '../runner/published-settlement.mjs';
import { readRecordFact } from './record-fact.mjs';
import { readRunAttemptId } from './run-attempt-id.mjs';
import { classifyRunAttempt, LIFECYCLE, OUTCOME_REASON } from './run-classification.mjs';
import { readRunSettlementRegistration } from './run-registration-reader.mjs';
import { readRunRepositoryIdentity } from './run-repository-identity.mjs';

export function rowAttemptOrderId(status, publication) {
  if (publication.kind === 'valid') return publication.record.orderId;
  const orderId = status?.order_id;
  return typeof orderId === 'string' ? orderId.trim() || null : null;
}

function readUnsettledAttempt({ runDir, names, liveness, statusFact, metaFact }, publication) {
  let runId = null;
  let repositoryIdentity = null;
  let classification = {
    lifecycle: LIFECYCLE.INDETERMINATE,
    outcome: null,
    outcomeReason: OUTCOME_REASON.UNREADABLE,
    endCause: null,
  };

  try {
    statusFact ??= readRecordFact(path.join(runDir, 'status.json'));
    repositoryIdentity = readRunRepositoryIdentity({ runDir, statusFact });
  } catch {
    // Keep reading the run ID when the repository identity cannot be read.
  }

  try {
    // A D18 name lookup failure leaves the row unreadable even if it also invalidated the publication.
    const canonicalNames = names === undefined ? undefined : { projectName: names.projectName, runName: names.runName };
    if (publication.kind === 'invalid') classification.outcomeReason = OUTCOME_REASON.INVALID;
    const runIdFact = readRunAttemptId({ runDir, names: canonicalNames });
    runId = runIdFact.runId;
    if (publication.kind === 'absent' && repositoryIdentity !== null) {
      metaFact ??= readRecordFact(path.join(runDir, 'meta.json'));
      const { markerFact } = readRunSettlementRegistration({ runDir, statusFact, runIdFact });
      classification = classifyRunAttempt({
        statusFact, metaFact, runIdFact, markerFact, settlementFact: publication, liveness,
      });
    }
  } catch {
    // Preserve the fields already read when the remaining evidence cannot be read.
  }

  return { runId, repositoryIdentity, ...classification };
}

export function readRowAttempt({
  runDir, names, status, liveness, statusFact, metaFact, publication = readPublishedSettlement(runDir, names),
}) {
  const { runId, lifecycle, outcome, outcomeReason, endCause, repositoryIdentity } =
    publication.kind === 'valid'
      ? publication.record
      : readUnsettledAttempt({ runDir, names, liveness, statusFact, metaFact }, publication);
  const orderId = rowAttemptOrderId(status, publication);
  return Object.freeze({ schema: 1, runId, orderId, lifecycle, outcome, outcomeReason, endCause, repositoryIdentity });
}
