/** OW-098 D24 records a stop request for a specific owner generation without storing a signal target. */
import fs from 'node:fs';
import path from 'node:path';
import { isRunId } from '../runner/run-id.mjs';
import { copyFields, isIsoTimestamp, parseRecordJsonBytes, requireField, requireKeys } from './run-settlement.mjs';

export const STOP_REQUEST_VERSION = 1;

const STOP_REQUEST_KEYS = ['version', 'runId', 'ownerGeneration', 'requestId', 'requestedAt'];

function requireOwnerGeneration(ownerGeneration) {
  requireField(Number.isInteger(ownerGeneration) && ownerGeneration >= 1,
    'ownerGeneration', 'must be a positive integer');
}

export function stopRequestFile(ownerGeneration) {
  requireOwnerGeneration(ownerGeneration);
  return `stop-request.${ownerGeneration}.json`;
}

export function buildStopRequest(facts) {
  requireKeys(facts, STOP_REQUEST_KEYS, 'stopRequest');
  const record = copyFields(facts, STOP_REQUEST_KEYS);
  requireField(record.version === STOP_REQUEST_VERSION, 'version', 'must be 1');
  requireField(isRunId(record.runId), 'runId', 'must be a recorded run ID');
  requireOwnerGeneration(record.ownerGeneration);
  requireField(isRunId(record.requestId), 'requestId', 'must be a v4 UUID');
  requireField(isIsoTimestamp(record.requestedAt), 'requestedAt', 'must be an ISO timestamp');
  return Object.freeze(record);
}

export function stopRequestBytes(record) {
  return Buffer.from(`${JSON.stringify(buildStopRequest(record), null, 2)}\n`, 'utf8');
}

export function parseStopRequestBytes(buffer, ownerGeneration) {
  const file = stopRequestFile(ownerGeneration);
  const record = buildStopRequest(parseRecordJsonBytes(buffer, file, 'Stop request'));
  requireField(record.ownerGeneration === ownerGeneration, 'ownerGeneration', 'must match the file name');
  return record;
}

export function readStopRequest(runDir, ownerGeneration) {
  const file = path.join(runDir, stopRequestFile(ownerGeneration));
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return Object.freeze({ kind: 'absent' });
    return Object.freeze({ kind: 'unreadable' });
  }

  try {
    return Object.freeze({ kind: 'present', value: parseStopRequestBytes(bytes, ownerGeneration), bytes });
  } catch {
    return Object.freeze({ kind: 'invalid' });
  }
}
