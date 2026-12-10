/** OW-098 D22 persists who may act so a successor can recover ownership after the holding process exits. */
import fs from 'node:fs';
import path from 'node:path';
import { isRunId } from '../runner/run-id.mjs';
import { copyFields, isIsoTimestamp, parseRecordJsonBytes, requireField, requireKeys } from './run-settlement.mjs';

export const ATTEMPT_OWNER_FILE = 'attempt-owner.json';
export const ATTEMPT_OWNER_VERSION = 1;
export const ATTEMPT_OWNER_ROLES = Object.freeze(['launcher', 'worker', 'closer']);

const RECORD_KEYS = ['version', 'runId', 'generation', 'owner', 'handoff', 'updatedAt'];
const OWNER_KEYS = ['role', 'pid', 'processStartedAt'];
const HANDOFF_KEYS = ['role', 'token', 'issuedAt'];

export function validateAttemptOwnerV1(value) {
  requireKeys(value, RECORD_KEYS, 'attemptOwner');
  const { version, runId, generation, owner, handoff, updatedAt } = value;
  requireField(version === ATTEMPT_OWNER_VERSION, 'version', 'must be 1');
  requireField(isRunId(runId), 'runId', 'must be a recorded run ID');
  requireField(Number.isInteger(generation) && generation >= 1, 'generation', 'must be a positive integer');
  requireKeys(owner, OWNER_KEYS, 'owner');
  requireField(ATTEMPT_OWNER_ROLES.includes(owner.role), 'owner.role', 'must be an attempt owner role');
  requireField(Number.isInteger(owner.pid) && owner.pid > 0 && owner.pid <= 0x7fffffff,
    'owner.pid', 'must be a positive 32-bit signed integer');
  requireField(Number.isFinite(owner.processStartedAt) && owner.processStartedAt > 0,
    'owner.processStartedAt', 'must be a finite positive number of epoch milliseconds');
  if (handoff !== null) {
    requireField(owner.role === 'launcher', 'handoff', 'requires a launcher owner');
    requireKeys(handoff, HANDOFF_KEYS, 'handoff');
    requireField(handoff.role === 'worker', 'handoff.role', 'must be worker');
    requireField(isRunId(handoff.token), 'handoff.token', 'must be a UUID');
    requireField(isIsoTimestamp(handoff.issuedAt), 'handoff.issuedAt', 'must be an ISO timestamp');
  }
  requireField(isIsoTimestamp(updatedAt), 'updatedAt', 'must be an ISO timestamp');
  return true;
}

export function buildAttemptOwnerV1(facts) {
  validateAttemptOwnerV1(facts);
  const record = copyFields(facts, RECORD_KEYS);
  record.owner = Object.freeze(copyFields(facts.owner, OWNER_KEYS));
  if (record.handoff !== null) record.handoff = Object.freeze(copyFields(facts.handoff, HANDOFF_KEYS));
  return Object.freeze(record);
}

export function attemptOwnerBytes(record) {
  return Buffer.from(`${JSON.stringify(buildAttemptOwnerV1(record), null, 2)}\n`, 'utf8');
}

export function parseAttemptOwnerBytes(buffer) {
  return buildAttemptOwnerV1(parseRecordJsonBytes(buffer, ATTEMPT_OWNER_FILE, 'Attempt owner'));
}

export function readAttemptOwner(runDir) {
  const file = path.join(runDir, ATTEMPT_OWNER_FILE);
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return Object.freeze({ kind: 'absent' });
    return Object.freeze({ kind: 'unreadable' });
  }

  try {
    return Object.freeze({ kind: 'present', value: parseAttemptOwnerBytes(bytes), bytes });
  } catch {
    return Object.freeze({ kind: 'invalid' });
  }
}
