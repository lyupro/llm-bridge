/** Implements OW-098 D19 by sealing immutable settlement bytes and publishing those exact bytes on retry. */
import fs from 'node:fs';
import path from 'node:path';
import { readRunAttemptId, RUN_ID_SOURCE } from '../meta/run-attempt-id.mjs';
import {
  buildSettlementCloseV1, SETTLEMENT_CLOSE_FILE, SETTLEMENT_CLOSE_VERSION, settlementCloseBytes,
} from '../meta/run-settlement-close.mjs';
import {
  buildSettlementV1, GAP_REASON, parseSettlementBytes, SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE, settlementBytes,
} from '../meta/run-settlement.mjs';
import { publishRunBytesOnce } from '../publish-once.mjs';

export const SETTLEMENT_INTEGRITY = 'ESETTLEMENTINTEGRITY';

function recordedRunId(runDir) {
  const { runId, source, reason } = readRunAttemptId({ runDir });
  if (source !== RUN_ID_SOURCE.RECORDED) {
    throw new Error(`Recorded run ID required for ${runDir} (${reason ?? source})`);
  }
  return runId;
}

export function recordSettlementClose(runDir, observations) {
  const runId = recordedRunId(runDir);
  const { finishedAt, endCause, recoveryDecision, reply } = observations;
  const record = buildSettlementCloseV1({
    version: SETTLEMENT_CLOSE_VERSION,
    runId,
    finishedAt,
    endCause,
    endCauseReason: endCause === null ? GAP_REASON.not_proven : null,
    recoveryDecision,
    reply,
  });
  const { outcome } = publishRunBytesOnce(path.join(runDir, SETTLEMENT_CLOSE_FILE), settlementCloseBytes(record));
  return { outcome: outcome === 'published' ? 'recorded' : 'already_recorded' };
}

function readValidatedSettlement(runDir, file) {
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return null;
    const bytes = fs.readFileSync(file);
    const { runId } = parseSettlementBytes(bytes);
    if (runId !== recordedRunId(runDir)) throw new Error('runId does not match the recorded run ID');
    return bytes;
  } catch (error) {
    throw Object.assign(new Error(`Settlement integrity failure for ${file}: ${error.message}`, { cause: error }), {
      code: SETTLEMENT_INTEGRITY,
    });
  }
}

export function sealRunSettlement(runDir, facts) {
  const runId = recordedRunId(runDir);
  if (facts.runId !== runId) throw new Error('facts.runId does not match the recorded run ID');

  const bytes = settlementBytes(buildSettlementV1(facts));
  const { outcome } = publishRunBytesOnce(path.join(runDir, SETTLEMENT_SEAL_FILE), bytes);
  return { outcome: outcome === 'published' ? 'sealed' : 'already_sealed' };
}

export function settleRun(runDir) {
  const settlementFile = path.join(runDir, SETTLEMENT_FILE);
  const seal = readValidatedSettlement(runDir, path.join(runDir, SETTLEMENT_SEAL_FILE));
  if (seal === null) {
    const settlement = readValidatedSettlement(runDir, settlementFile);
    return { outcome: settlement === null ? 'unsealed' : 'existing' };
  }

  const { outcome } = publishRunBytesOnce(settlementFile, seal);
  return { outcome };
}
