/** Reads and reconciles the on-disk settlement marker under OW-098 D20. */
import fs from 'node:fs';
import path from 'node:path';
import { readRunAttemptId, RUN_ID_SOURCE } from './run-attempt-id.mjs';
import { SETTLEMENT_MARKER_GENERATION } from './run-classification.mjs';
import { parseRunRegistrationBytes, RUN_REGISTRATION_FILE, RUN_REGISTRATION_VERSION } from './run-registration-record.mjs';
import { parseRecordJsonBytes } from './run-settlement.mjs';

export const SETTLEMENT_GENERATION_STATUS_KEY = 'settlement_generation';

function result(markerFact, registration = null) {
  return Object.freeze({ markerFact: Object.freeze(markerFact), registration });
}

function hasStatusMarker(statusFact) {
  return statusFact.kind === 'present' && Object.hasOwn(statusFact.value, SETTLEMENT_GENERATION_STATUS_KEY);
}

function isOtherRegistrationVersion(bytes) {
  let value;
  try {
    value = parseRecordJsonBytes(bytes, RUN_REGISTRATION_FILE, 'Run registration');
  } catch {
    return false;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'version')) {
    return false;
  }
  const { version } = value;
  return Number.isSafeInteger(version) && version > 0 && version !== RUN_REGISTRATION_VERSION;
}

export function readRunSettlementRegistration({ runDir, statusFact, runIdFact }) {
  const file = path.join(runDir, RUN_REGISTRATION_FILE);
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return result({ kind: 'unreadable' });
    if (hasStatusMarker(statusFact)) return result({ kind: 'conflict' });
    return result({ kind: statusFact.kind === 'present' ? 'absent' : statusFact.kind });
  }

  let registration;
  try {
    registration = parseRunRegistrationBytes(bytes);
  } catch {
    // D20 preserves an unknown format as positive marker evidence without trusting its generation.
    return isOtherRegistrationVersion(bytes) ? result({ kind: 'present', value: null }) : result({ kind: 'invalid' });
  }

  if (runIdFact.source !== RUN_ID_SOURCE.RECORDED || registration.runId !== runIdFact.runId) {
    return result({ kind: 'conflict' });
  }
  if (hasStatusMarker(statusFact)) {
    const generation = statusFact.value[SETTLEMENT_GENERATION_STATUS_KEY];
    if (!Number.isSafeInteger(generation) || generation <= 0) return result({ kind: 'invalid' });
    if (generation !== registration.settlementGeneration) return result({ kind: 'conflict' });
  }

  return result({ kind: 'present', value: registration.settlementGeneration }, registration);
}

export function readAttemptMarker({ runDir, statusFact }) {
  const registrationResult = readRunSettlementRegistration({
    runDir, statusFact, runIdFact: readRunAttemptId({ runDir }),
  });
  const { markerFact, registration } = registrationResult;
  if (markerFact.kind === 'absent') return { marker: 'absent', registrationResult };
  if (markerFact.kind === 'present' && markerFact.value === SETTLEMENT_MARKER_GENERATION &&
      registration?.settlementGeneration === SETTLEMENT_MARKER_GENERATION) {
    return { marker: 'marked', registrationResult };
  }
  return { marker: 'integrity', registrationResult };
}
