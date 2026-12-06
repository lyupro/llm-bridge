/**
 * OW-098 D22 freezes the closer's outcome so a successor can finish the same close after a crash.
 * OW-098 7.4g7d (D24) adds v2 to freeze the worker's own stop attempt and child exit observation.
 */
import fs from 'node:fs';
import path from 'node:path';
import { RECORDED_STATUS } from '../runner/recorded-statuses.mjs';
import { isRunId } from '../runner/run-id.mjs';
import { ATTEMPT_OWNER_ROLES } from './run-attempt-owner.mjs';
import {
  copyFields, isIsoTimestamp, isNullableString, parseRecordJsonBytes, RECOVERY_DECISION_KEYS, RECOVERY_DISPOSITION,
  requireField, requireKeys, validateEndCause, validateRecoveryDecision,
} from './run-settlement.mjs';

export const SETTLEMENT_INTENT_FILE = 'settlement-intent.json';
export const SETTLEMENT_INTENT_VERSION = 1;
export const SETTLEMENT_INTENT_VERSION_OWNER_STOP = 2;
export const INTENT_PROOF_KIND = Object.freeze({
  owner_gone: 'owner_gone',
  owner_stop_observed: 'owner_stop_observed',
});

const INTENT_KEYS = ['version', 'runId', 'ownerGeneration', 'proof', 'verdict', 'statusPatch', 'close'];
const PROOF_KEYS = ['kind', 'ownerRole', 'ownerPid', 'ownerGeneration', 'identity'];
const OWNER_STOP_PROOF_KEYS = [
  'kind', 'requestId', 'ownerRole', 'ownerPid', 'ownerProcessStartedAt', 'ownerGeneration', 'acceptedAt', 'kill', 'childExit',
];
const KILL_KEYS = ['method', 'status', 'error'];
const CHILD_EXIT_KEYS = ['code', 'signal', 'observedAt'];
const CLOSE_KEYS = ['finishedAt', 'endCause', 'endCauseReason', 'recoveryDecision', 'reply'];

function requirePlainObject(value, field) {
  const prototype = value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.getPrototypeOf(value);
  requireField(prototype === Object.prototype || prototype === null, field, 'must be a plain object');
}

function requirePayload(value, keys, field) {
  requirePlainObject(value, field);
  for (const key of keys) {
    requireField(Object.prototype.propertyIsEnumerable.call(value, key), `${field}.${key}`, 'is required');
  }
}

function validateOwnerPid(ownerPid) {
  requireField(Number.isInteger(ownerPid) && ownerPid > 0 && ownerPid <= 0x7fffffff,
    'proof.ownerPid', 'must be a positive 32-bit signed integer');
}

function validateOwnerGoneProof(proof, ownerGeneration) {
  requireKeys(proof, PROOF_KEYS, 'proof');
  requireField(proof.kind === INTENT_PROOF_KIND.owner_gone, 'proof.kind', 'must be owner_gone');
  requireField(ATTEMPT_OWNER_ROLES.includes(proof.ownerRole), 'proof.ownerRole', 'must be an attempt owner role');
  validateOwnerPid(proof.ownerPid);
  requireField(Number.isInteger(proof.ownerGeneration) && proof.ownerGeneration >= 1
    && proof.ownerGeneration < ownerGeneration, 'proof.ownerGeneration', 'must be a positive prior generation');
  requireField(proof.identity === 'dead' || proof.identity === 'foreign', 'proof.identity', 'must be dead or foreign');
}

function validateOwnerStopProof(proof, ownerGeneration) {
  requireKeys(proof, OWNER_STOP_PROOF_KEYS, 'proof');
  requireField(proof.kind === INTENT_PROOF_KIND.owner_stop_observed, 'proof.kind', 'must be owner_stop_observed');
  requireField(isRunId(proof.requestId), 'proof.requestId', 'must be a recorded run ID');
  requireField(proof.ownerRole === 'worker', 'proof.ownerRole', 'must be worker');
  validateOwnerPid(proof.ownerPid);
  requireField(Number.isFinite(proof.ownerProcessStartedAt) && proof.ownerProcessStartedAt > 0,
    'proof.ownerProcessStartedAt', 'must be a finite positive epoch time in milliseconds');
  requireField(proof.ownerGeneration === ownerGeneration, 'proof.ownerGeneration', 'must match ownerGeneration');

  const { kill, childExit } = proof;
  requirePlainObject(kill, 'proof.kill');
  requireKeys(kill, KILL_KEYS, 'proof.kill');
  requireField(['signal', 'kill', 'taskkill'].includes(kill.method),
    'proof.kill.method', 'must be signal, kill or taskkill');
  requireField(kill.status === null || Number.isInteger(kill.status), 'proof.kill.status', 'must be an integer or null');
  requireField(isNullableString(kill.error), 'proof.kill.error', 'must be a string or null');

  requirePlainObject(childExit, 'proof.childExit');
  requireKeys(childExit, CHILD_EXIT_KEYS, 'proof.childExit');
  requireField(childExit.code === null || Number.isInteger(childExit.code),
    'proof.childExit.code', 'must be an integer or null');
  requireField(isNullableString(childExit.signal), 'proof.childExit.signal', 'must be a string or null');
}

function requireObservedByFinish(value, finishedAt, field) {
  requireField(isIsoTimestamp(value), field, 'must be an ISO timestamp');
  const observedMs = Date.parse(value);
  const finishedMs = Date.parse(finishedAt);
  // Date.parse drops sub-millisecond digits, which can still distinguish observations from the finish.
  const fraction = (timestamp) => (timestamp.match(/\.(\d+)/)?.[1] ?? '').replace(/0+$/, '');
  requireField(observedMs < finishedMs || (observedMs === finishedMs && fraction(value) <= fraction(finishedAt)),
    field, 'must not be later than close.finishedAt');
}

function validateIntent(value, v1Only) {
  requireKeys(value, INTENT_KEYS, 'settlementIntent');
  const { version, runId, ownerGeneration, proof, verdict, statusPatch, close } = value;
  const ownerStop = version === SETTLEMENT_INTENT_VERSION_OWNER_STOP;
  requireField(version === SETTLEMENT_INTENT_VERSION || (!v1Only && ownerStop),
    'version', v1Only ? 'must be 1' : 'must be 1 or 2');
  requireField(isRunId(runId), 'runId', 'must be a recorded run ID');
  requireField(Number.isInteger(ownerGeneration) && ownerGeneration >= 1,
    'ownerGeneration', 'must be a positive integer');

  // Report a known version/proof mismatch before checking the other version's keys.
  if (!v1Only && proof?.kind === (ownerStop ? INTENT_PROOF_KIND.owner_gone : INTENT_PROOF_KIND.owner_stop_observed)) {
    const expectedKind = ownerStop ? INTENT_PROOF_KIND.owner_stop_observed : INTENT_PROOF_KIND.owner_gone;
    requireField(false, 'proof.kind', `must be ${expectedKind}`);
  }
  if (ownerStop) validateOwnerStopProof(proof, ownerGeneration);
  else validateOwnerGoneProof(proof, ownerGeneration);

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
  if (ownerStop) {
    requireObservedByFinish(proof.acceptedAt, close.finishedAt, 'proof.acceptedAt');
    requireObservedByFinish(proof.childExit.observedAt, close.finishedAt, 'proof.childExit.observedAt');
    requireField(close.endCause === null, 'endCause', 'must be null for owner_stop_observed');
  }
  validateEndCause(close.endCause, close.endCauseReason);
  validateRecoveryDecision(close.recoveryDecision);
  if (ownerStop) {
    requireField(close.recoveryDecision.disposition === RECOVERY_DISPOSITION.not_applicable,
      'recoveryDecision.disposition', 'must be not_applicable for owner_stop_observed');
  }
  requireField(isNullableString(close.reply), 'close.reply', 'must be a string or null');
  return true;
}

export function validateSettlementIntentV1(value) {
  return validateIntent(value, true);
}

export function validateSettlementIntent(value) {
  return validateIntent(value, false);
}

function freezePayload(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freezePayload(child);
  }
  return value;
}

function copyIntent(facts) {
  const record = copyFields(facts, INTENT_KEYS);
  if (record.version === SETTLEMENT_INTENT_VERSION_OWNER_STOP) {
    const proof = copyFields(facts.proof, OWNER_STOP_PROOF_KEYS);
    proof.kill = Object.freeze(copyFields(proof.kill, KILL_KEYS));
    proof.childExit = Object.freeze(copyFields(proof.childExit, CHILD_EXIT_KEYS));
    record.proof = Object.freeze(proof);
  } else {
    record.proof = Object.freeze(copyFields(facts.proof, PROOF_KEYS));
  }
  record.verdict = freezePayload(structuredClone(facts.verdict));
  record.statusPatch = freezePayload(structuredClone(facts.statusPatch));
  const close = copyFields(facts.close, CLOSE_KEYS);
  close.recoveryDecision = Object.freeze(copyFields(facts.close.recoveryDecision, RECOVERY_DECISION_KEYS));
  record.close = Object.freeze(close);
  return Object.freeze(record);
}

export function buildSettlementIntentV1(facts) {
  validateSettlementIntentV1(facts);
  return copyIntent(facts);
}

export function buildSettlementIntent(facts) {
  validateSettlementIntent(facts);
  return copyIntent(facts);
}

export function settlementIntentBytes(record) {
  validateSettlementIntent(record);
  return Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8');
}

export function parseSettlementIntentBytes(buffer) {
  return buildSettlementIntent(parseRecordJsonBytes(buffer, SETTLEMENT_INTENT_FILE, 'Settlement intent'));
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
