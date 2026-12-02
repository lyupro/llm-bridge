/** OW-098 D16 requires proven closure before legacy records can establish an outcome. */
import { isRecordedStatus } from '../runner/recorded-statuses.mjs';

export const LIFECYCLE = Object.freeze({
  IN_FLIGHT: 'in_flight',
  TERMINAL: 'terminal',
  INDETERMINATE: 'indeterminate',
});

export const OUTCOME_REASON = Object.freeze({
  NOT_TERMINAL: 'not_terminal',
  CLOSURE_UNPROVEN: 'closure_unproven',
  ABSENT: 'absent',
  UNREADABLE: 'unreadable',
  INVALID: 'invalid',
  UNRECOGNIZED: 'unrecognized',
  CONFLICT: 'conflict',
});

function legacyClassification(lifecycle, outcome, outcomeReason) {
  return Object.freeze({ evidence: 'legacy', lifecycle, outcome, outcomeReason, endCause: null });
}

export function classifyLegacyRun({ statusFact, metaFact, liveness }) {
  if (statusFact.kind !== 'present') {
    return legacyClassification(LIFECYCLE.INDETERMINATE, null, statusFact.kind);
  }
  if (liveness?.state === 'running') {
    return legacyClassification(LIFECYCLE.IN_FLIGHT, null, OUTCOME_REASON.NOT_TERMINAL);
  }

  const status = statusFact.value;
  const meta = metaFact.kind === 'present' ? metaFact.value : null;
  const finishedAt = meta?.finished_at;
  const closedByLiveness = liveness?.state === 'finished'
    && typeof finishedAt === 'string' && finishedAt.trim() !== '';
  if (status.state !== 'finished' && !closedByLiveness) {
    return legacyClassification(LIFECYCLE.INDETERMINATE, null, OUTCOME_REASON.CLOSURE_UNPROVEN);
  }

  if (metaFact.kind !== 'present') {
    return legacyClassification(LIFECYCLE.TERMINAL, null, metaFact.kind);
  }
  const outcome = meta.status;
  if (!isRecordedStatus(outcome)) {
    return legacyClassification(LIFECYCLE.TERMINAL, null, OUTCOME_REASON.UNRECOGNIZED);
  }
  if (Object.hasOwn(status, 'status') && status.status !== outcome) {
    return legacyClassification(LIFECYCLE.TERMINAL, null, OUTCOME_REASON.CONFLICT);
  }
  return legacyClassification(LIFECYCLE.TERMINAL, outcome, null);
}
