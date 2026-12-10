/** Builds and validates the immutable settlement snapshot defined by OW-098 D19. */
import { isUtf8 } from 'node:buffer';
import { parseJsonText } from '../json-file.mjs';
import { isRecordedStatus } from '../runner/recorded-statuses.mjs';
import { isRunId } from '../runner/run-id.mjs';
import { LIFECYCLE, OUTCOME_REASON } from './run-classification.mjs';
import { IDENTITY_KEYS, isRepositoryIdentityV1 } from './run-repository-identity.mjs';
import { DELIVERY_V2_KEYS, SETTLEMENT_VERSION_V2, validateSettlementEvidenceV2 } from './run-settlement-v2.mjs';

export const SETTLEMENT_FILE = 'settlement.json';
export const SETTLEMENT_SEAL_FILE = 'settlement-seal.json';
export const SETTLEMENT_VERSION = 1;

export const END_CAUSE = Object.freeze({
  completed: 'completed',
  deadline_stop: 'deadline_stop',
  pre_start_refusal: 'pre_start_refusal',
  infrastructure_failure: 'infrastructure_failure',
  abandoned: 'abandoned',
  manual_stop: 'manual_stop',
});

export const GAP_REASON = Object.freeze({
  not_captured: 'not_captured',
  not_attempted: 'not_attempted',
  not_reported: 'not_reported',
  absent: 'absent',
  unreadable: 'unreadable',
  not_proven: 'not_proven',
});

export const RECOVERY_DISPOSITION = Object.freeze({
  not_applicable: 'not_applicable',
  reserved: 'reserved',
  refused: 'refused',
  interrupted: 'interrupted',
});

const SETTLEMENT_KEYS = [
  'version', 'runId', 'orderId', 'phase', 'agent', 'repositoryIdentity', 'registeredAt', 'finishedAt',
  'lifecycle', 'outcome', 'outcomeReason', 'endCause', 'endCauseReason', 'recoveryDecision', 'artifacts',
  'delivery', 'model',
];
export const RECOVERY_DECISION_KEYS = Object.freeze(['disposition', 'childRunId', 'reason']);
const ARTIFACT_KEYS = ['path', 'sha256', 'reason'];
const DELIVERY_KEYS = [
  'stdinSha256', 'taskBodySha256', 'bodyIncludedAndWriteCompleted', 'resumedFromRunId', 'reason',
];
export const MODEL_KEYS = Object.freeze(['served', 'servedSource', 'servedReason', 'requested', 'requestedSource']);

const ISO_TIMESTAMP = /^((?:\d{4}|[+-]\d{6})-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const SHA256 = /^[0-9a-f]{64}$/;

export function requireField(condition, field, expectation) {
  if (!condition) throw new TypeError(`${field} ${expectation}`);
}

function requireRecord(value, field) {
  requireField(value !== null && typeof value === 'object' && !Array.isArray(value),
    field, 'must be an object');
}

export function requireKeys(value, keys, prefix = '') {
  requireRecord(value, prefix || 'settlement');
  const fieldName = (key) => prefix ? `${prefix}.${String(key)}` : String(key);
  for (const key of keys) {
    requireField(Object.prototype.propertyIsEnumerable.call(value, key), fieldName(key), 'is required');
  }
  for (const key of Reflect.ownKeys(value)) {
    requireField(keys.includes(key), fieldName(key), 'is not allowed');
  }
}

export function isNullableString(value) {
  return value === null || typeof value === 'string';
}

export function isNullableSha256(value) {
  return value === null || (typeof value === 'string' && SHA256.test(value));
}

export function isIsoTimestamp(value) {
  if (typeof value !== 'string') return false;
  const match = ISO_TIMESTAMP.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  // Date.parse can roll an impossible calendar day into the next month.
  const date = new Date(match[1]);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(`${match[1]}T`);
}

export function validateEndCause(endCause, endCauseReason) {
  requireField(endCause === null || Object.values(END_CAUSE).includes(endCause),
    'endCause', 'must be an end cause or null');
  requireField(endCauseReason === (endCause === null ? GAP_REASON.not_proven : null),
    'endCauseReason', 'must be not_proven when the end cause is absent and null otherwise');
}

export function validateRecoveryDecision(recoveryDecision) {
  requireKeys(recoveryDecision, RECOVERY_DECISION_KEYS, 'recoveryDecision');
  const { disposition, childRunId, reason } = recoveryDecision;
  requireField(Object.values(RECOVERY_DISPOSITION).includes(disposition),
    'recoveryDecision.disposition', 'must be a recovery disposition');
  requireField(disposition === RECOVERY_DISPOSITION.reserved ? isRunId(childRunId) : childRunId === null,
    'recoveryDecision.childRunId', 'must be a run ID for a reservation and null otherwise');
  const requiresReason = disposition === RECOVERY_DISPOSITION.refused
    || disposition === RECOVERY_DISPOSITION.interrupted;
  requireField(requiresReason ? typeof reason === 'string' : reason === null,
    'recoveryDecision.reason', 'must be a string for refusal or interruption and null otherwise');
}

function validateArtifact(artifact, field) {
  requireKeys(artifact, ARTIFACT_KEYS, field);
  const { path, sha256, reason } = artifact;
  requireField(path === null || (typeof path === 'string' && path.length > 0
    && path !== '.' && path !== '..' && !/[\\/:\0]/.test(path)),
    `${field}.path`, 'must be an attempt-relative file name or null');
  requireField(isNullableSha256(sha256),
    `${field}.sha256`, 'must be 64 lowercase hexadecimal characters or null');
  requireField(sha256 === null ? Object.values(GAP_REASON).includes(reason) : reason === null,
    `${field}.reason`, 'must be a gap reason when the hash is absent and null otherwise');
}

function validateDelivery(delivery) {
  requireKeys(delivery, DELIVERY_KEYS, 'delivery');
  for (const key of DELIVERY_KEYS.slice(0, -1)) {
    requireField(delivery[key] === null, `delivery.${key}`, 'must be null in v1');
  }
  requireField(delivery.reason === GAP_REASON.not_captured || delivery.reason === GAP_REASON.not_attempted,
    'delivery.reason', 'must be not_captured or not_attempted in v1');
}

function validateModel(model) {
  requireKeys(model, MODEL_KEYS, 'model');
  requireField(model.served === null, 'model.served', 'must be null in v1');
  requireField(model.servedSource === null, 'model.servedSource', 'must be null in v1');
  requireField(model.servedReason === GAP_REASON.not_reported || model.servedReason === GAP_REASON.not_captured,
    'model.servedReason', 'must be not_reported or not_captured in v1');
  validateRequestedModel(model);
}

export function validateRequestedModel(model) {
  requireField(isNullableString(model.requested), 'model.requested', 'must be a string or null');
  requireField(model.requested === null ? model.requestedSource === null : typeof model.requestedSource === 'string',
    'model.requestedSource', 'must be a string when a model was requested and null otherwise');
}

function validateSettlementFields(value, version) {
  requireKeys(value, SETTLEMENT_KEYS);
  requireField(value.version === version, 'version', `must be ${version}`);
  requireField(isRunId(value.runId), 'runId', 'must be a recorded run ID');
  requireField(isNullableString(value.orderId), 'orderId', 'must be a string or null');
  requireField(isNullableString(value.phase), 'phase', 'must be a string or null');
  requireField(typeof value.agent === 'string' && value.agent.length > 0, 'agent', 'must be a non-empty string');
  requireKeys(value.repositoryIdentity, IDENTITY_KEYS, 'repositoryIdentity');
  requireField(isRepositoryIdentityV1(value.repositoryIdentity), 'repositoryIdentity', 'must be a D17 v1 identity');
  requireField(isIsoTimestamp(value.registeredAt), 'registeredAt', 'must be an ISO timestamp');
  requireField(value.finishedAt === null || isIsoTimestamp(value.finishedAt),
    'finishedAt', 'must be an ISO timestamp or null');
  requireField(value.lifecycle === LIFECYCLE.TERMINAL, 'lifecycle', 'must be terminal');
  requireField(value.outcome === null || isRecordedStatus(value.outcome),
    'outcome', 'must be a recorded status or null');
  requireField(value.outcome === null ? Object.values(OUTCOME_REASON).includes(value.outcomeReason)
    : value.outcomeReason === null, 'outcomeReason', 'must name a gap in outcome evidence or be null when recorded');
  validateEndCause(value.endCause, value.endCauseReason);
  validateRecoveryDecision(value.recoveryDecision);
  requireKeys(value.artifacts, ['task', 'report'], 'artifacts');
  validateArtifact(value.artifacts.task, 'artifacts.task');
  validateArtifact(value.artifacts.report, 'artifacts.report');
}

export function validateSettlementV1(value) {
  validateSettlementFields(value, SETTLEMENT_VERSION);
  validateDelivery(value.delivery);
  validateModel(value.model);
  return true;
}

export function copyFields(value, keys) {
  return Object.fromEntries(keys.map((key) => [key, value[key]]));
}

export function buildSettlementV1(facts) {
  validateSettlementV1(facts);
  return snapshotSettlement(facts, DELIVERY_KEYS);
}

function snapshotSettlement(facts, deliveryKeys) {
  const record = copyFields(facts, SETTLEMENT_KEYS);

  // D19 seals the historical identity as read, with a copy of the root commit list owned by the snapshot.
  const identity = copyFields(facts.repositoryIdentity, IDENTITY_KEYS);
  if (Array.isArray(identity.rootCommits)) identity.rootCommits = Object.freeze([...identity.rootCommits]);
  record.repositoryIdentity = Object.freeze(identity);
  record.recoveryDecision = Object.freeze(copyFields(facts.recoveryDecision, RECOVERY_DECISION_KEYS));
  record.artifacts = Object.freeze({
    task: Object.freeze(copyFields(facts.artifacts.task, ARTIFACT_KEYS)),
    report: Object.freeze(copyFields(facts.artifacts.report, ARTIFACT_KEYS)),
  });
  record.delivery = Object.freeze(copyFields(facts.delivery, deliveryKeys));
  record.model = Object.freeze(copyFields(facts.model, MODEL_KEYS));
  return Object.freeze(record);
}

function validateSettlement(value) {
  requireRecord(value, 'settlement');
  switch (value.version) {
    case SETTLEMENT_VERSION:
      validateSettlementV1(value);
      return DELIVERY_KEYS;
    case SETTLEMENT_VERSION_V2:
      validateSettlementFields(value, SETTLEMENT_VERSION_V2);
      validateSettlementEvidenceV2(value);
      return DELIVERY_V2_KEYS;
    default:
      throw new TypeError('version must be 1 or 2');
  }
}

export function buildSettlement(facts) {
  return snapshotSettlement(facts, validateSettlement(facts));
}

export function settlementBytes(record) {
  validateSettlement(record);
  return Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8');
}

export function parseRecordJsonBytes(buffer, file, recordName) {
  requireField(Buffer.isBuffer(buffer), 'buffer', 'must be a Buffer');
  if (!isUtf8(buffer)) throw new SyntaxError(`${recordName} bytes must be UTF-8`);
  try {
    return parseJsonText(file, buffer.toString('utf8'));
  } catch (error) {
    throw new SyntaxError(error.message, { cause: error });
  }
}

export function parseSettlementBytes(buffer) {
  const record = parseRecordJsonBytes(buffer, SETTLEMENT_FILE, 'Settlement');
  return buildSettlement(record);
}
