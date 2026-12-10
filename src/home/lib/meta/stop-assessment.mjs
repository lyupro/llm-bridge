/**
 * Classify why a finished run has no usable result from frozen stop facts, without
 * deciding recovery. Plan_80 A2/A5: recollection must give the same answer, so only
 * frozen facts are inputs; stdout arrivals are not the calibrated silence signal.
 * OW-098 D9: the blocker comes from the status owner because three hand-written chains
 * let a new status silently get no blocker.
 */
import { silenceAgeMs } from '../codex-session-log.mjs';
import { isRecordedStatus, recordedStatus, RECORDED_STATUS } from '../runner/recorded-statuses.mjs';

// OW-066 B2: stored grants now include consecutive empty resume exhaustion.
export const GRANT_POLICY_VERSION = 3;

// OW-066: one empty resume is inconclusive; two consecutive empty passes exhaust the thread.
const EMPTY_RESUME_LIMIT = 2;

// One reading of O1's evidence for both paths: two copies of this rule could drift apart.
const codexProvenGone = (stop) => ['stopped', 'exited'].includes(stop?.tree_stop?.state);

// OW-074 D2: recovery policy cannot authorize continuing on the overloaded model.
const stopBlockerFor = (status, stopFact) =>
  stopFact?.kind ?? (isRecordedStatus(status) ? recordedStatus(status).stopBlocker : null);

// Plan_80 E13/O2: grants depend on safety, identity and failure evidence, not the diagnosed stall kind.
export function grantBlockers(args) {
  return collectGrantBlockers(args, stopBlockerFor(args.status, args.stopFact));
}

function collectGrantBlockers({ resultOk, turnFailed, agentWrites, threadId, stop, emptyResumes = 0 }, stopBlocker) {
  const blockers = [];
  if (resultOk) blockers.push('result-present');
  // OW-074: a resume would continue the overloaded model's thread.
  if (stopBlocker !== null) blockers.push(stopBlocker);
  if (stop?.trigger === 'spawn-error' || stop?.trigger === 'stream-error') blockers.push('runner-error');
  // OW-078: resume succeeded 1/4 after Codex-failed turns versus 4/4 after our deadline stops.
  // Codex failing the turn is evidence against resuming, regardless of the diagnosed reason.
  if (turnFailed && !resultOk) blockers.push('codex-turn-failed');
  if (agentWrites) blockers.push('writer-role-not-approved');
  if (!stop) blockers.push('stop-record-missing');
  if (!threadId) blockers.push('thread-unavailable');
  if (stop?.session?.state !== 'observed') {
    blockers.push(`session-evidence-${stop?.session?.state ?? 'not-observed'}`);
  }
  if (!codexProvenGone(stop)) blockers.push('process-tree-stop-unverified');
  if (emptyResumes >= EMPTY_RESUME_LIMIT) blockers.push('empty-resumes-exhausted');
  return blockers;
}

export function assessStop({ status, resultOk, turnFailed, outputLimit, agentWrites, threadId, stop, stopFact, silencePolicy, recoveryPolicy, resumedFrom, emptyResumes = 0 }) {
  const stopBlocker = stopBlockerFor(status, stopFact);
  const cause = stop?.trigger ?? null;
  const sessionState = stop?.session?.state ?? null;
  const commandFacts = stop?.session?.at_reference?.commands;
  const commands = {
    state: commandFacts?.state ?? null,
    reason: commandFacts?.reason ?? null,
    pending_count: Array.isArray(commandFacts?.pending) ? commandFacts.pending.length : null,
  };
  const silence = silenceAgeMs(stop?.session?.at_reference, stop?.stopped_at);
  const threshold = typeof silencePolicy?.threshold_ms === 'number' ? silencePolicy.threshold_ms : null;
  let kind;
  // OW-098 D24: a filled result cannot hide an accepted operator stop.
  if (cause === 'operator-request') kind = cause;
  else if (resultOk) kind = 'result-present';
  else if (stopBlocker !== null) kind = stopBlocker;
  else if (!stop) kind = 'evidence-unknown';
  else if (cause === 'spawn-error' || cause === 'stream-error') kind = 'runner-error';
  else if (status === RECORDED_STATUS.FAIL && outputLimit) kind = 'output-limit';
  else if (cause === 'exit') kind = 'process-exit-no-result';
  else if (commands.state === 'in-flight') kind = 'command-in-flight';
  // Plan_80 E28: silence never armed a real stop; only deadlines establish this cause.
  else if (cause === 'deadline') {
    if (commands.state !== 'none' || silence.ms === null) kind = 'evidence-unknown';
    else if (threshold === null) kind = 'silence-unclassified';
    else kind = silence.ms >= threshold ? 'silent-stall-candidate' : 'recent-activity';
  } else kind = 'evidence-unknown';

  const situation = {
    version: 1,
    kind,
    cause,
    silence_ms: silence.ms,
    silence_reason: silence.reason,
    threshold_ms: threshold,
    commands,
    session_state: sessionState,
    result_file_state: stop?.result_file?.state ?? null,
  };
  const automatic = [];
  if (recoveryPolicy === null || typeof recoveryPolicy !== 'object') {
    automatic.push('recovery-policy-missing');
  } else {
    if (recoveryPolicy.enabled !== true) automatic.push('recovery-not-enabled');
    if (recoveryPolicy.brake?.value === 'off') automatic.push('recovery-brake-off');
    if (!Number.isInteger(recoveryPolicy.budget_ms) || recoveryPolicy.budget_ms <= 0) {
      automatic.push('recovery-budget-unconfigured');
    }
  }
  if (typeof resumedFrom === 'string' && resumedFrom.length > 0) automatic.push('recovery-attempt-spent');
  const grant = collectGrantBlockers({ resultOk, turnFailed, agentWrites, threadId, stop, emptyResumes }, stopBlocker);
  const factual = [];
  if (cause === 'operator-request') factual.push('operator-stop-accepted');
  if (resultOk) factual.push('result-present');
  if (stopBlocker !== null) factual.push(stopBlocker);
  if (turnFailed && !resultOk) factual.push('codex-turn-failed');
  if (agentWrites) factual.push('writer-role-not-approved');
  if (!threadId) factual.push('thread-unavailable');
  if (sessionState !== 'observed') factual.push(`session-evidence-${sessionState ?? 'not-observed'}`);
  if (commands.state === 'in-flight') factual.push('command-in-flight');
  else if (commands.state !== 'none') factual.push('command-evidence-unknown');
  automatic.push(...factual);
  if (threshold === null) automatic.push('threshold-unconfigured');
  // Without evidence or a calibrated threshold nobody knows whether this was a stall, so
  // "not a stall" would be a claim; E15/O4 also requires the diagnosed stall kind for eligibility.
  if (!['evidence-unknown', 'silence-unclassified', 'silent-stall-candidate'].includes(kind)) {
    automatic.push('not-silent-stall');
  }
  if (!codexProvenGone(stop)) automatic.push('process-tree-stop-unverified');
  // E15/O4: only a diagnosed stall continues; a refusal with no named reason would print "blocked ()".
  if (kind !== 'silent-stall-candidate' && automatic.length === 0) automatic.push('stall-not-established');

  const actions = {
    'operator-request': 'retain-stop-facts',
    'result-present': 'retain-stop-facts',
    limit: 'retain-stop-facts',
    unavailable: 'retain-stop-facts',
    capacity: 'retain-stop-facts',
    'capacity-then-silence': 'retain-stop-facts',
    'output-limit': 'narrow-order-or-lower-effort',
    'silent-stall-candidate': 'retain-stop-facts',
    'recent-activity': 'retain-stop-facts',
    'process-exit-no-result': 'inspect-exit-and-drain',
    'command-in-flight': 'inspect-command-effects',
    'evidence-unknown': 'inspect-evidence',
    'silence-unclassified': 'calibrate-silence-threshold',
    'runner-error': 'inspect-runner-error',
  };
  return {
    situation,
    continuation_eligibility: {
      version: 3,
      automatic: { allowed: automatic.length === 0, blocking_reasons: automatic },
      grant: { allowed: grant.length === 0, policy_version: GRANT_POLICY_VERSION, blocking_reasons: grant },
    },
    treatment: { version: 1, effect: 'diagnostic-only', action: actions[kind] },
  };
}
