/** Preserves the closer's observations for crash recovery under OW-098 D20. */
import fs from 'node:fs';
import path from 'node:path';
import { isRunId } from '../runner/run-id.mjs';
import {
  copyFields, isIsoTimestamp, isNullableString, parseRecordJsonBytes, RECOVERY_DECISION_KEYS,
  requireField, requireKeys, validateEndCause, validateRecoveryDecision,
} from './run-settlement.mjs';

export const SETTLEMENT_CLOSE_FILE = 'settlement-close.json';
export const SETTLEMENT_CLOSE_VERSION = 1;

const CLOSE_KEYS = ['version', 'runId', 'finishedAt', 'endCause', 'endCauseReason', 'recoveryDecision', 'reply'];

export function validateSettlementCloseV1(value) {
  requireKeys(value, CLOSE_KEYS, 'settlementClose');
  requireField(value.version === SETTLEMENT_CLOSE_VERSION, 'version', 'must be 1');
  requireField(isRunId(value.runId), 'runId', 'must be a recorded run ID');
  requireField(value.finishedAt === null || isIsoTimestamp(value.finishedAt),
    'finishedAt', 'must be an ISO timestamp or null');
  validateEndCause(value.endCause, value.endCauseReason);
  validateRecoveryDecision(value.recoveryDecision);
  requireField(isNullableString(value.reply), 'reply', 'must be a string or null');
  return true;
}

export function buildSettlementCloseV1(facts) {
  validateSettlementCloseV1(facts);
  const record = copyFields(facts, CLOSE_KEYS);
  record.recoveryDecision = Object.freeze(copyFields(facts.recoveryDecision, RECOVERY_DECISION_KEYS));
  return Object.freeze(record);
}

export function settlementCloseBytes(record) {
  validateSettlementCloseV1(record);
  return Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8');
}

export function parseSettlementCloseBytes(buffer) {
  return buildSettlementCloseV1(parseRecordJsonBytes(buffer, SETTLEMENT_CLOSE_FILE, 'Settlement close'));
}

export function readSettlementClose(runDir) {
  const file = path.join(runDir, SETTLEMENT_CLOSE_FILE);
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return Object.freeze({ kind: 'absent' });
    return Object.freeze({ kind: 'unreadable' });
  }

  try {
    return Object.freeze({ kind: 'present', value: parseSettlementCloseBytes(bytes), bytes });
  } catch {
    return Object.freeze({ kind: 'invalid' });
  }
}
