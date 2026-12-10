/** Builds and validates the immutable run registration record defined by OW-098 D20. */
import { isRunId } from '../runner/run-id.mjs';
import { IDENTITY_KEYS, isRepositoryIdentityV1 } from './run-repository-identity.mjs';
import {
  copyFields, isIsoTimestamp, isNullableString, parseRecordJsonBytes, requireField, requireKeys,
} from './run-settlement.mjs';

export const RUN_REGISTRATION_FILE = 'run-registration.json';
export const RUN_REGISTRATION_VERSION = 1;
export const REQUESTED_MODEL_SOURCE = Object.freeze(['config', 'family', 'codex default', 'family-unresolved']);

const REGISTRATION_KEYS = [
  'version', 'runId', 'settlementGeneration', 'orderId', 'phase', 'agent', 'registeredAt',
  'requestedModel', 'requestedModelSource', 'repositoryIdentity',
];

export function validateRunRegistrationV1(value) {
  requireKeys(value, REGISTRATION_KEYS, 'registration');
  requireField(value.version === RUN_REGISTRATION_VERSION, 'version', 'must be 1');
  requireField(isRunId(value.runId), 'runId', 'must be a recorded run ID');
  requireField(Number.isSafeInteger(value.settlementGeneration) && value.settlementGeneration > 0,
    'settlementGeneration', 'must be a positive safe integer');
  requireField(isNullableString(value.orderId), 'orderId', 'must be a string or null');
  requireField(isNullableString(value.phase), 'phase', 'must be a string or null');
  requireField(typeof value.agent === 'string' && value.agent.length > 0, 'agent', 'must be a non-empty string');
  requireField(isIsoTimestamp(value.registeredAt), 'registeredAt', 'must be an ISO timestamp');
  const { requestedModel, requestedModelSource } = value;
  requireField(REQUESTED_MODEL_SOURCE.includes(requestedModelSource),
    'requestedModelSource', 'must be a run profile model source');
  const unpinnedModel = requestedModelSource === 'codex default' || requestedModelSource === 'family-unresolved';
  requireField(unpinnedModel ? requestedModel === null : typeof requestedModel === 'string' && requestedModel.length > 0,
    'requestedModel', 'must be null for an unpinned source and a non-empty string otherwise');
  requireKeys(value.repositoryIdentity, IDENTITY_KEYS, 'repositoryIdentity');
  requireField(isRepositoryIdentityV1(value.repositoryIdentity), 'repositoryIdentity', 'must be a D17 v1 identity');
  return true;
}

export function buildRunRegistrationV1(facts) {
  validateRunRegistrationV1(facts);
  const record = copyFields(facts, REGISTRATION_KEYS);
  const identity = copyFields(facts.repositoryIdentity, IDENTITY_KEYS);
  if (identity.rootCommits !== null) identity.rootCommits = Object.freeze([...identity.rootCommits]);
  record.repositoryIdentity = Object.freeze(identity);
  return Object.freeze(record);
}

export function runRegistrationBytes(record) {
  validateRunRegistrationV1(record);
  return Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8');
}

export function parseRunRegistrationBytes(buffer) {
  return buildRunRegistrationV1(parseRecordJsonBytes(buffer, RUN_REGISTRATION_FILE, 'Run registration'));
}
