/** OW-098 D22 freezes the closer's outcome so a successor can finish the same close after a crash. */
import fs from 'node:fs';
import path from 'node:path';
import { RECORDED_STATUS } from '../runner/recorded-statuses.mjs';
import { isRunId } from '../runner/run-id.mjs';
import { ATTEMPT_OWNER_ROLES } from './run-attempt-owner.mjs';
import {
  copyFields, isIsoTimestamp, isNullableString, parseRecordJsonBytes, RECOVERY_DECISION_KEYS,
  requireField, requireKeys, validateEndCause, validateRecoveryDecision,
} from './run-settlement.mjs';

export const SETTLEMENT_INTENT_FILE = 'settlement-intent.json';
export const SETTLEMENT_INTENT_VERSION = 1;
export const INTENT_PROOF_KIND = Object.freeze({ owner_gone: 'owner_gone' });

const INTENT_KEYS = ['version', 'runId', 'ownerGeneration', 'proof', 'verdict', 'statusPatch', 'close'];
const PROOF_KEYS = ['kind', 'ownerRole', 'ownerPid', 'ownerGeneration', 'identity'];
const CLOSE_KEYS = ['finishedAt', 'endCause', 'endCauseReason', 'recoveryDecision', 'reply'];

function requirePayload(value, keys, field) {
  const prototype = value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.getPrototypeOf(value);
  requireField(prototype === Object.prototype || prototype === null, field, 'must be a plain object');
  for (const key of keys) {
    requireField(Object.prototype.propertyIsEnumerable.call(value, key), `${field}.${key}`, 'is required');
  }
}

export function validateSettlementIntentV1(value) {
  requireKeys(value, INTENT_KEYS, 'settlementIntent');
  const { version, runId, ownerGeneration, proof, verdict, statusPatch, close } = value;
  requireField(version === SETTLEMENT_INTENT_VERSION, 'version', 'must be 1');
  requireField(isRunId(runId), 'runId', 'must be a recorded run ID');
  requireField(Number.isInteger(ownerGeneration) && ownerGeneration >= 1,
    'ownerGeneration', 'must be a positive integer');

  requireKeys(proof, PROOF_KEYS, 'proof');
  requireField(proof.kind === INTENT_PROOF_KIND.owner_gone, 'proof.kind', 'must be owner_gone');
  requireField(ATTEMPT_OWNER_ROLES.includes(proof.ownerRole), 'proof.ownerRole', 'must be an attempt owner role');
  requireField(Number.isInteger(proof.ownerPid) && proof.ownerPid > 0 && proof.ownerPid <= 0x7fffffff,
    'proof.ownerPid', 'must be a positive 32-bit signed integer');
  requireField(Number.isInteger(proof.ownerGeneration) && proof.ownerGeneration >= 1
    && proof.ownerGeneration < ownerGeneration, 'proof.ownerGeneration', 'must be a positive prior generation');
  requireField(proof.identity === 'dead' || proof.identity === 'foreign', 'proof.identity', 'must be dead or foreign');

  requirePayload(verdict, ['status', 'finished_at'], 'verdict');
  requireField(verdict.status === RECORDED_STATUS.FAIL, 'verdict.status', 'must be FAIL');
  requireField(isIsoTimestamp(verdict.finished_at), 'verdict.finished_at', 'must be an ISO timestamp');

  requirePayload(statusPatch, ['state', 'status', 'finished_at'], 'statusPatch');
  requireField(typeof statusPatch.state === 'string' && statusPatch.state.length > 0,
    'statusPatch.state', 'must be a non-empty string');
  requireField(statusPatch.status === verdict.status, 'statusPatch.status', 'must match verdict.status');
  requireField(statusPatch.finished_at === verdict.finished_at, 'statusPatch.finished_at', 'must match verdict.finished_at');

  requireKeys(close, CLOSE_KEYS, 'close');
  requireField(close.finishedAt === verdict.finished_at, 'close.finishedAt', 'must match verdict.finished_at');
  validateEndCause(close.endCause, close.endCauseReason);
  validateRecoveryDecision(close.recoveryDecision);
  requireField(isNullableString(close.reply), 'close.reply', 'must be a string or null');
  return true;
}

function freezePayload(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freezePayload(child);
  }
  return value;
}

export function buildSettlementIntentV1(facts) {
  validateSettlementIntentV1(facts);
  const record = copyFields(facts, INTENT_KEYS);
  record.proof = Object.freeze(copyFields(facts.proof, PROOF_KEYS));
  record.verdict = freezePayload(structuredClone(facts.verdict));
  record.statusPatch = freezePayload(structuredClone(facts.statusPatch));
  const close = copyFields(facts.close, CLOSE_KEYS);
  close.recoveryDecision = Object.freeze(copyFields(facts.close.recoveryDecision, RECOVERY_DECISION_KEYS));
  record.close = Object.freeze(close);
  return Object.freeze(record);
}

export function settlementIntentBytes(record) {
  validateSettlementIntentV1(record);
  return Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8');
}

export function parseSettlementIntentBytes(buffer) {
  return buildSettlementIntentV1(parseRecordJsonBytes(buffer, SETTLEMENT_INTENT_FILE, 'Settlement intent'));
}

export function readSettlementIntent(runDir) {
  const file = path.join(runDir, SETTLEMENT_INTENT_FILE);
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return Object.freeze({ kind: 'absent' });
    return Object.freeze({ kind: 'unreadable' });
  }

  try {
    return Object.freeze({ kind: 'present', value: parseSettlementIntentBytes(bytes), bytes });
  } catch {
    return Object.freeze({ kind: 'invalid' });
  }
}
