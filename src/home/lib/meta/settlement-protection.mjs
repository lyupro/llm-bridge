/** Decides whether OW-098 7.4i settlement evidence requires cleanup to protect the entire attempt. */
import fs from 'node:fs';
import path from 'node:path';
import { isMarkedRunDirName, RUN_ID_FILE } from '../runner/run-id.mjs';
import { readValidatedSettlement, SETTLEMENT_INTEGRITY } from '../runner/run-settlement-seal.mjs';
import { readRecordFact } from './record-fact.mjs';
import { readAttemptMarker } from './run-registration-reader.mjs';
import { RUN_REGISTRATION_FILE } from './run-registration-record.mjs';
import { parseSettlementBytes, SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE } from './run-settlement.mjs';

function decision(protectedRun, reason) {
  return Object.freeze({ protected: protectedRun, reason });
}

function entryExists(file) {
  return Boolean(fs.lstatSync(file, { throwIfNoEntry: false }));
}

function inspectSettlement(runDir, name, absentReason, invalidReason) {
  const file = path.join(runDir, name);
  if (!entryExists(file)) return { reason: absentReason };
  try {
    const bytes = readValidatedSettlement(runDir, file);
    return bytes === null ? { reason: 'uninspectable' } : { bytes };
  } catch (error) {
    if (error.code !== SETTLEMENT_INTEGRITY) throw error;
    return { reason: invalidReason };
  }
}

export function settlementCleanupProtection(runDir) {
  try {
    fs.readdirSync(runDir);
    const statusFile = path.join(runDir, 'status.json');
    const statusFact = readRecordFact(statusFile);
    const { marker, registrationResult: { registration } } = readAttemptMarker({ runDir, statusFact });
    if (marker === 'absent') {
      // The marker readers also report ENOENT for dangling links, so cleanup must prove absence.
      if (entryExists(path.join(runDir, RUN_REGISTRATION_FILE)) ||
          (statusFact.kind === 'absent' && entryExists(statusFile))) {
        return decision(true, 'marker-integrity');
      }
      // OW-098 7.4j J2 protects the D18 reservation before startup status is written.
      if (statusFact.kind === 'absent' && isMarkedRunDirName(path.basename(runDir)) &&
          !entryExists(path.join(runDir, RUN_ID_FILE))) {
        return decision(true, 'registration-incomplete');
      }
      return decision(false, 'legacy');
    }
    if (marker === 'integrity') {
      return decision(true, 'marker-integrity');
    }

    const receipt = inspectSettlement(runDir, SETTLEMENT_FILE, 'unreceipted', 'receipt-invalid');
    if (receipt.reason) return decision(true, receipt.reason);
    // The validator rereads the recorded ID, so bind the receipt to the registration seen above.
    if (parseSettlementBytes(receipt.bytes).runId !== registration.runId) return decision(true, 'receipt-invalid');
    const seal = inspectSettlement(runDir, SETTLEMENT_SEAL_FILE, 'seal-invalid', 'seal-invalid');
    if (seal.reason) return decision(true, seal.reason);
    return receipt.bytes.equals(seal.bytes)
      ? decision(false, 'settled')
      : decision(true, 'receipt-mismatch');
  } catch {
    return decision(true, 'uninspectable');
  }
}
