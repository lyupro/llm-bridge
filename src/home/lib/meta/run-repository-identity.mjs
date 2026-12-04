/** Reads the run's historical repository identity for OW-098 D17. */
import path from 'node:path';
import {
  IDENTITY_REASON, REPOSITORY_IDENTITY_FILE, REPOSITORY_IDENTITY_VERSION,
} from '../runner/repository-identity.mjs';
import { readRecordFact } from './record-fact.mjs';

export const READER_REASON = Object.freeze({
  LEGACY: 'legacy',
  MISSING: 'missing',
  UNDETERMINED: 'undetermined',
  UNREADABLE: 'unreadable',
  INVALID: 'invalid',
  UNSUPPORTED_VERSION: 'unsupported_version',
});

export const IDENTITY_KEYS = Object.freeze(['version', 'gitCommonDir', 'rootCommits', 'reason']);
const WRITER_REASONS = new Set(Object.values(IDENTITY_REASON));
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function isValidV1(record) {
  if (Object.keys(record).length !== IDENTITY_KEYS.length ||
      !IDENTITY_KEYS.every((key) => Object.hasOwn(record, key))) return false;

  const { gitCommonDir, rootCommits, reason } = record;
  if (gitCommonDir !== null && (typeof gitCommonDir !== 'string' ||
      !(path.win32.isAbsolute(gitCommonDir) || path.posix.isAbsolute(gitCommonDir)))) return false;

  if (reason === null) {
    return gitCommonDir !== null && Array.isArray(rootCommits) &&
      rootCommits.every((id, index) => typeof id === 'string' && OBJECT_ID.test(id) &&
        (index === 0 || rootCommits[index - 1] < id));
  }
  return WRITER_REASONS.has(reason) && rootCommits === null &&
    (gitCommonDir === null || reason === IDENTITY_REASON.SHALLOW_HISTORY || reason === IDENTITY_REASON.PROBE_FAILED);
}

export function isRepositoryIdentityV1(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    value.version === REPOSITORY_IDENTITY_VERSION && isValidV1(value);
}

function failure(reason) {
  return Object.freeze({ version: null, gitCommonDir: null, rootCommits: null, reason });
}

export function readRunRepositoryIdentity({ runDir, statusFact }) {
  const fact = readRecordFact(path.join(runDir, REPOSITORY_IDENTITY_FILE));
  if (fact.kind === 'absent') {
    if (statusFact.kind !== 'present') return failure(READER_REASON.UNDETERMINED);
    return failure(statusFact.value.repository_identity_expected === true ? READER_REASON.MISSING : READER_REASON.LEGACY);
  }
  if (fact.kind === 'unreadable') return failure(READER_REASON.UNREADABLE);
  if (fact.kind === 'invalid') return failure(READER_REASON.INVALID);

  const { value } = fact;
  if (value.version !== REPOSITORY_IDENTITY_VERSION) return failure(READER_REASON.UNSUPPORTED_VERSION);
  if (!isRepositoryIdentityV1(value)) return failure(READER_REASON.INVALID);
  const { version, gitCommonDir, rootCommits, reason } = value;
  return Object.freeze({
    version, gitCommonDir, rootCommits: rootCommits === null ? null : Object.freeze([...rootCommits]), reason,
  });
}
