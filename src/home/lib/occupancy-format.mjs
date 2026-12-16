/** Owns the names, schemas and set digest of the occupancy store (OW-098 D37/D41) so readers and writers never spell them twice. */
import { createHash } from 'node:crypto';

export const OCCUPANCY_FORMAT_VERSION = 1;
export const OCCUPANCY_MARKER_FILE = 'marker.json';
export const OCCUPANCY_EVIDENCE_FILE = 'storage-evidence.json';
export const OCCUPANCY_RECORD_FORMAT = 'llm-bridge-occupancy-record';
export const OCCUPANCY_STATES = Object.freeze(['idle', 'pending', 'active']);
export const OCCUPANCY_INVALID_REASONS = Object.freeze([
  'not-object', 'wrong-format', 'unknown-version', 'bad-count', 'bad-digest',
  'key-mismatch', 'unknown-state', 'missing-field', 'bad-field', 'extra-field',
]);

const MARKER_FORMAT = 'llm-bridge-occupancy-marker';
const COMMON_FIELDS = Object.freeze(['format', 'version', 'treeKey', 'state', 'since']);
const PENDING_FIELDS = Object.freeze([...COMMON_FIELDS, 'runDir', 'runId', 'token', 'launcher']);
const RECORD_FIELDS = Object.freeze({
  idle: COMMON_FIELDS,
  pending: PENDING_FIELDS,
  active: Object.freeze([...PENDING_FIELDS, 'worker']),
});
const PROCESS_FIELDS = Object.freeze(['pid', 'startedAt']);

export function isOccupancyTreeKey(value) {
  return typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/.test(value);
}

function assertTreeKey(treeKey) {
  if (!isOccupancyTreeKey(treeKey)) {
    throw new TypeError('Occupancy tree key must be 64 lowercase hexadecimal characters');
  }
}

export function occupancyRecordFile(treeKey) {
  assertTreeKey(treeKey);
  return `${treeKey}.json`;
}

export function occupancySetDigest(treeKeys) {
  if (!Array.isArray(treeKeys)) throw new TypeError('Occupancy tree keys must be an array');
  const keys = new Set();
  for (const treeKey of treeKeys) {
    assertTreeKey(treeKey);
    if (keys.has(treeKey)) throw new TypeError('Duplicate occupancy tree key');
    keys.add(treeKey);
  }
  return createHash('sha256')
    .update('llm-bridge-occupancy-set:v1\n')
    .update([...keys].sort().join('\n'))
    .digest('hex');
}

export function buildOccupancyMarker({ treeKeys }) {
  const digest = occupancySetDigest(treeKeys);
  return Object.freeze({
    format: MARKER_FORMAT,
    version: OCCUPANCY_FORMAT_VERSION,
    count: treeKeys.length,
    digest,
  });
}

function invalid(reason) {
  return { ok: false, reason };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function headerProblem(value, format) {
  if (!isObject(value)) return 'not-object';
  if (!Object.hasOwn(value, 'format') || value.format !== format) return 'wrong-format';
  if (!Object.hasOwn(value, 'version') || value.version !== OCCUPANCY_FORMAT_VERSION) {
    return 'unknown-version';
  }
  return null;
}

export function validateOccupancyMarker(value) {
  const problem = headerProblem(value, MARKER_FORMAT);
  if (problem) return invalid(problem);
  if (!Object.hasOwn(value, 'count') || !Number.isInteger(value.count) || value.count < 0) {
    return invalid('bad-count');
  }
  if (!Object.hasOwn(value, 'digest') || !isOccupancyTreeKey(value.digest)) {
    return invalid('bad-digest');
  }
  return { ok: true, marker: value };
}

function fieldProblem(value, fields) {
  if (Object.keys(value).some((field) => !fields.includes(field))) return 'extra-field';
  if (fields.some((field) => !Object.hasOwn(value, field))) return 'missing-field';
  return null;
}

function isIsoDate(value) {
  if (typeof value !== 'string') return false;
  const [date, time, extra] = value.split('T', 3);
  const match = /^(\d{4}|[+-]\d{6})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.exec(date);
  if (!match) return false;
  const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:[.,]\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3])(?::?[0-5]\d)?)?$/;
  if (extra !== undefined || (time !== undefined && !timePattern.test(time))) return false;

  const [, yearText, month, day] = match;
  const year = Number(yearText);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysPerMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return Number(day) <= daysPerMonth[Number(month) - 1];
}

function processProblem(value) {
  if (!isObject(value)) return 'bad-field';
  const problem = fieldProblem(value, PROCESS_FIELDS);
  if (problem) return problem;
  if (!Number.isInteger(value.pid) || value.pid <= 0 || !Number.isFinite(value.startedAt)) {
    return 'bad-field';
  }
  return null;
}

export function validateOccupancyRecord(value, { treeKey }) {
  const header = headerProblem(value, OCCUPANCY_RECORD_FORMAT);
  if (header) return invalid(header);
  if (!Object.hasOwn(value, 'treeKey') || value.treeKey !== treeKey || !isOccupancyTreeKey(treeKey)) {
    return invalid('key-mismatch');
  }
  if (!Object.hasOwn(value, 'state') || !OCCUPANCY_STATES.includes(value.state)) {
    return invalid('unknown-state');
  }

  // D41 keeps writers blocked when this format cannot account for every field.
  const fields = fieldProblem(value, RECORD_FIELDS[value.state]);
  if (fields) return invalid(fields);
  if (!isIsoDate(value.since)) return invalid('bad-field');
  if (value.state !== 'idle') {
    if ([value.runDir, value.runId, value.token].some((field) => typeof field !== 'string' || field.length === 0)) {
      return invalid('bad-field');
    }
    const launcher = processProblem(value.launcher);
    if (launcher) return invalid(launcher);
  }
  if (value.state === 'active') {
    const worker = processProblem(value.worker);
    if (worker) return invalid(worker);
  }
  return { ok: true, record: value };
}
