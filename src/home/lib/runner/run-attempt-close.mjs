/** Closes a worker-owned attempt in OW-098 D20 publication order. */
import path from 'node:path';
import { readRecordFact } from '../meta/record-fact.mjs';
import { readRunAttemptId } from '../meta/run-attempt-id.mjs';
import { SETTLEMENT_MARKER_GENERATION } from '../meta/run-classification.mjs';
import { readRunSettlementRegistration } from '../meta/run-registration-reader.mjs';
import { PUBLISH_CONFLICT } from '../publish-once.mjs';
import { emitReply, REPLY_OUTCOME } from './run-context.mjs';
import { closeRegisteredRunSettlement, recordSettlementClose } from './run-settlement-seal.mjs';

function diagnose(message) {
  try {
    process.stderr.write(`run-codex: settlement close ${message.replace(/[\r\n\u2028\u2029]+/g, ' ')}\n`);
  } catch {
    // D20 diagnostics are best effort so a failed close still reaches autocommit.
  }
}

export function closeWorkerAttempt(runDir, { reply, observations }) {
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

  let stage = 'record';
  let replyResult = null;
  let settlement = marker === 'marked' ? 'blocked' : null;
  try {
    if (marker === 'marked') {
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
    if (marker === 'marked' && stage !== 'reply' && !(stage === 'record' && error.code === PUBLISH_CONFLICT)) {
      settlement = 'failed';
    }
  }
  if (diagnostic !== null) diagnose(diagnostic);
  return Object.freeze({ marker, reply: replyResult, settlement });
}
