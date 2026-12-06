/** Closes a runner-owned attempt in OW-098 D20 publication order. */
import path from 'node:path';
import { readRecordFact } from '../meta/record-fact.mjs';
import { readRunAttemptId } from '../meta/run-attempt-id.mjs';
import { SETTLEMENT_MARKER_GENERATION } from '../meta/run-classification.mjs';
import { readRunSettlementRegistration } from '../meta/run-registration-reader.mjs';
import { PUBLISH_CONFLICT } from '../publish-once.mjs';
import { requireHeldAttemptGate } from './attempt-gate.mjs';
import { emitReply, ownsAttempt, REPLY_OUTCOME } from './run-context.mjs';
import { closeRegisteredRunSettlement, recordSettlementClose } from './run-settlement-seal.mjs';

function diagnose(message) {
  try {
    process.stderr.write(`run-codex: settlement close ${message.replace(/[\r\n\u2028\u2029]+/g, ' ')}\n`);
  } catch {
    // D20 diagnostics are best effort so a failed close still reaches autocommit.
  }
}

export function decideAttemptMarker(runDir) {
  let marker = 'integrity';
  let diagnostic = null;
  let registrationResult;
  try {
    registrationResult = readRunSettlementRegistration({
      runDir,
      statusFact: readRecordFact(path.join(runDir, 'status.json')),
      runIdFact: readRunAttemptId({ runDir }),
    });
    const { markerFact, registration } = registrationResult;
    if (markerFact.kind === 'absent') marker = 'absent';
    else if (markerFact.kind === 'present' && markerFact.value === SETTLEMENT_MARKER_GENERATION &&
        registration?.settlementGeneration === SETTLEMENT_MARKER_GENERATION) marker = 'marked';
    else {
      const evidence = markerFact.kind === 'present' ? `generation ${markerFact.value}` : markerFact.kind;
      diagnostic = `marker: ${evidence}`;
    }
  } catch (error) {
    diagnostic = `marker: ${error.message}`;
  }
  return { marker, diagnostic, registrationResult };
}

// OW-098 7.4f3: freeze the fresh FAIL's observations for repair to seal later.
export function recordOwnedCrashClose(runDir, options) {
  const gate = options?.gate;
  if (gate === undefined && !ownsAttempt(runDir)) return Object.freeze({ recorded: false, marker: 'unowned' });
  let stage = 'marker';
  try {
    const { marker, diagnostic } = decideAttemptMarker(runDir);
    if (diagnostic !== null) diagnose(diagnostic);
    if (marker !== 'marked') return Object.freeze({ recorded: false, marker });

    stage = 'record';
    if (gate !== undefined) requireHeldAttemptGate(runDir, gate);
    const { reply, observations, repliesToFile } = options;
    if (typeof repliesToFile !== 'boolean') throw new TypeError('Crash reply route is required');
    const { outcome } = recordSettlementClose(runDir, { ...observations, reply: repliesToFile ? reply : null });
    if (outcome !== 'recorded' && outcome !== 'already_recorded') throw new Error(`close record ${outcome}`);
    return Object.freeze({ recorded: true });
  } catch (error) {
    diagnose(`${stage}: ${error?.message ?? error}`);
    return Object.freeze({ recorded: false });
  }
}

export function closeWorkerAttempt(runDir, { reply, observations, gate }) {
  let { marker, diagnostic, registrationResult } = decideAttemptMarker(runDir);
  let stage = 'record';
  let replyResult = null;
  let settlement = marker === 'marked' ? 'blocked' : null;
  try {
    if (marker === 'marked') {
      if (gate !== undefined) requireHeldAttemptGate(runDir, gate);
      const { outcome } = recordSettlementClose(runDir, { ...observations, reply });
      if (outcome !== 'recorded' && outcome !== 'already_recorded') throw new Error(`close record ${outcome}`);
    }
    stage = 'reply';
    replyResult = emitReply(reply);
    // An unmarked attempt retains emitReply's legacy behavior, including a returned failure.
    if (marker !== 'absent') {
      const { outcome, code } = replyResult;
      if (outcome !== REPLY_OUTCOME.PUBLISHED && outcome !== REPLY_OUTCOME.EXISTING) {
        throw new Error(code ? `${outcome} (${code})` : outcome);
      }
      if (marker === 'marked') {
        stage = 'seal or settle';
        closeRegisteredRunSettlement(runDir, registrationResult, observations);
        settlement = 'settled';
      }
    }
  } catch (error) {
    const failure = `${stage}: ${error.message}`;
    diagnostic = diagnostic === null ? failure : `${diagnostic}, ${failure}`;
    const blockedRecord = stage === 'record' && (error.code === PUBLISH_CONFLICT ||
      (gate !== undefined && error.code === 'EATTEMPTGATE'));
    if (marker === 'marked' && stage !== 'reply' && !blockedRecord) {
      settlement = 'failed';
    }
  }
  if (diagnostic !== null) diagnose(diagnostic);
  return Object.freeze({ marker, reply: replyResult, settlement });
}

export function closeOwnedConsoleAttempt(runDir, { reply, observations, gate }) {
  const decision = ownsAttempt(runDir) ? decideAttemptMarker(runDir) : { marker: 'unowned', diagnostic: null };
  const { marker, registrationResult } = decision;
  let { diagnostic } = decision;
  let recorded = false;
  let settlement = null;
  if (marker === 'marked') {
    try {
      if (gate !== undefined) requireHeldAttemptGate(runDir, gate);
      const { outcome } = recordSettlementClose(runDir, { ...observations, reply: null });
      if (outcome !== 'recorded' && outcome !== 'already_recorded') throw new Error(`close record ${outcome}`);
      recorded = true;
    } catch (error) {
      diagnostic = `record: ${error?.message ?? error}`;
      const blockedRecord = error?.code === PUBLISH_CONFLICT ||
        (gate !== undefined && error?.code === 'EATTEMPTGATE');
      settlement = blockedRecord ? 'blocked' : 'failed';
    }
  }

  try {
    console.log(reply);
  } catch (error) {
    if (marker === 'marked' && diagnostic === null) diagnostic = `reply: ${error?.message ?? error}`;
  }

  // OW-098 7.4f2: ownership and the reply:null record are sufficient to seal this route.
  if (recorded) {
    try {
      closeRegisteredRunSettlement(runDir, registrationResult, observations);
      settlement = 'settled';
    } catch (error) {
      const failure = `seal or settle: ${error?.message ?? error}`;
      diagnostic = diagnostic === null ? failure : `${diagnostic}, ${failure}`;
      settlement = 'failed';
    }
  }
  if (diagnostic !== null) diagnose(diagnostic);
  return Object.freeze({ marker, reply: REPLY_OUTCOME.CONSOLE, settlement });
}
