/** Closes marked OW-098 D19/D20 runs and provides seal validation for OW-098 7.4h repair. */
import fs from 'node:fs';
import path from 'node:path';
import { readRecordFact } from '../meta/record-fact.mjs';
import { readRunAttemptId, RUN_ID_SOURCE } from '../meta/run-attempt-id.mjs';
import { SETTLEMENT_MARKER_GENERATION } from '../meta/run-classification.mjs';
import { readRunSettlementRegistration } from '../meta/run-registration-reader.mjs';
import {
  buildSettlementCloseV1, SETTLEMENT_CLOSE_FILE, SETTLEMENT_CLOSE_VERSION, settlementCloseBytes,
} from '../meta/run-settlement-close.mjs';
import {
  buildSettlement, GAP_REASON, parseSettlementBytes, SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE, settlementBytes,
} from '../meta/run-settlement.mjs';
import { publishRunBytesOnce } from '../publish-once.mjs';
import { publishDeliveryDiagnostics } from './delivery-integrity.mjs';
import { collectRunSettlementFacts } from './run-settlement-facts.mjs';

export const SETTLEMENT_INTEGRITY = 'ESETTLEMENTINTEGRITY';

export function recordedRunId(runDir, names) {
  const { runId, source, reason } = readRunAttemptId({ runDir, names });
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

export function readValidatedSettlement(runDir, file, names) {
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return null;
    const bytes = fs.readFileSync(file);
    const { runId } = parseSettlementBytes(bytes);
    if (runId !== recordedRunId(runDir, names)) throw new Error('runId does not match the recorded run ID');
    return bytes;
  } catch (error) {
    throw Object.assign(new Error(`Settlement integrity failure for ${file}: ${error.message}`, { cause: error }), {
      code: SETTLEMENT_INTEGRITY,
    });
  }
}

export function sealRunSettlement(runDir, { deliveryDiagnostics, ...facts }) {
  const runId = recordedRunId(runDir);
  if (facts.runId !== runId) throw new Error('facts.runId does not match the recorded run ID');

  const bytes = settlementBytes(buildSettlement(facts));
  if (deliveryDiagnostics) publishDeliveryDiagnostics(runDir, runId, deliveryDiagnostics);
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

export function closeRunSettlement(runDir, observations) {
  const result = readRunSettlementRegistration({
    runDir,
    statusFact: readRecordFact(path.join(runDir, 'status.json')),
    runIdFact: readRunAttemptId({ runDir }),
  });
  if (result.markerFact.kind === 'absent') return Object.freeze({ outcome: 'unmarked' });
  return closeRegisteredRunSettlement(runDir, result, observations);
}

export function closeRegisteredRunSettlement(runDir, registrationResult, observations) {
  const { markerFact, registration } = registrationResult ?? {};
  try {
    if (markerFact?.kind !== 'present' || markerFact.value !== SETTLEMENT_MARKER_GENERATION ||
        registration?.settlementGeneration !== SETTLEMENT_MARKER_GENERATION) {
      const marker = markerFact?.kind === 'present' ? `generation ${markerFact.value}` : markerFact?.kind;
      throw new Error(`marker ${marker ?? 'missing'}`);
    }
    if (registration.runId !== recordedRunId(runDir)) {
      throw new Error('registration runId does not match the recorded run ID');
    }
  } catch (error) {
    throw Object.assign(new Error(`Settlement integrity failure for ${runDir}: ${error.message}`), {
      code: SETTLEMENT_INTEGRITY,
    });
  }

  let seal = 'already_sealed';
  // D20 makes the first seal final, even if the closer's evidence has since changed.
  if (!fs.lstatSync(path.join(runDir, SETTLEMENT_SEAL_FILE), { throwIfNoEntry: false })) {
    const { finishedAt, endCause, recoveryDecision } = observations;
    const facts = collectRunSettlementFacts(runDir, { registration, finishedAt, endCause, recoveryDecision });
    ({ outcome: seal } = sealRunSettlement(runDir, facts));
  }
  const { outcome: settlement } = settleRun(runDir);
  return Object.freeze({ outcome: 'settled', seal, settlement });
}
