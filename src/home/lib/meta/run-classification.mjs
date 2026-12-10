/** Classifies run attempts by their closure evidence under OW-098 D16, D19, and D35. */
import { isRecordedStatus } from '../runner/recorded-statuses.mjs';
import { RUN_ID_SOURCE } from './run-attempt-id.mjs';

export const SETTLEMENT_MARKER_GENERATION = 1;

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

function unsettledClassification(lifecycle, outcomeReason) {
  return Object.freeze({ evidence: 'settlement', lifecycle, outcome: null, outcomeReason, endCause: null });
}

export function classifyRunAttempt({ markerFact, runIdFact, settlementFact, statusFact, metaFact, liveness }) {
  const settlementKind = settlementFact.kind;
  if (settlementKind === 'present'
    && runIdFact.source === RUN_ID_SOURCE.RECORDED
    && settlementFact.value.runId === runIdFact.runId) {
    // OW-098 D35 keeps published closure authoritative even if the marker is later damaged or lost.
    const { outcome, outcomeReason, endCause } = settlementFact.value;
    return Object.freeze({ evidence: 'settlement', lifecycle: LIFECYCLE.TERMINAL, outcome, outcomeReason, endCause });
  }

  const markerKind = markerFact.kind;
  if (markerKind === 'absent') {
    return classifyLegacyRun({ statusFact, metaFact, liveness });
  }
  if (markerKind === 'unreadable' || markerKind === 'invalid' || markerKind === 'conflict') {
    return unsettledClassification(LIFECYCLE.INDETERMINATE, markerKind);
  }
  if (markerFact.value !== SETTLEMENT_MARKER_GENERATION) {
    return unsettledClassification(LIFECYCLE.INDETERMINATE, OUTCOME_REASON.UNRECOGNIZED);
  }
  if (runIdFact.source !== RUN_ID_SOURCE.RECORDED) {
    return unsettledClassification(LIFECYCLE.INDETERMINATE, OUTCOME_REASON.CONFLICT);
  }

  // D19 requires a settlement bound to the registered run ID to establish closure.
  if (settlementKind === 'present') {
    return unsettledClassification(LIFECYCLE.INDETERMINATE, OUTCOME_REASON.CONFLICT);
  }
  if (settlementKind === 'unreadable' || settlementKind === 'invalid') {
    return unsettledClassification(LIFECYCLE.INDETERMINATE, settlementKind);
  }
  if (liveness?.state === 'running') {
    return unsettledClassification(LIFECYCLE.IN_FLIGHT, OUTCOME_REASON.NOT_TERMINAL);
  }
  return unsettledClassification(LIFECYCLE.INDETERMINATE, OUTCOME_REASON.CLOSURE_UNPROVEN);
}
