/** Decodes Plan_86 D4 check records and derives admission from their Windows observations. */
import { win32 } from 'node:path';
import { isGitCommitId } from '../../src/home/lib/git-commit-id.mjs';
import { parseJsonText } from '../../src/home/lib/json-file.mjs';
import { parseCodexReleaseLine } from '../../src/home/lib/runner/codex-home-root-refusal-releases.mjs';

export const CHECK_RECORD_SCHEMA = 1;

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const sha256 = /^[0-9a-f]{64}$/;
const hexBytes = /^(?:[0-9a-f]{2})*$/i;
const timestamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/;
export const SANDBOX_ARGV = Object.freeze([
  'sandbox', '-c', 'sandbox_mode=workspace-write', '-c', 'windows.sandbox=elevated', '--',
]);

const isString = (value) => typeof value === 'string' && !value.includes('\0');
const isText = (value) => isString(value) && value.trim().length > 0;
const matches = (pattern) => (value) => typeof value === 'string' && pattern.test(value);
const nullable = (check) => (value) => value === null || check(value);
const isStatus = (value) => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const isTextArray = (value) => Array.isArray(value) && value.every(isText);
const isBoolean = (value) => typeof value === 'boolean';

function isUtcTimestamp(value) {
  if (typeof value !== 'string' || !timestamp.test(value)) return false;
  const time = Date.parse(value);
  const canonical = value.length === 20 ? `${value.slice(0, -1)}.000Z` : value;
  return Number.isFinite(time) && new Date(time).toISOString() === canonical;
}

const isLocalPath = (value) => isText(value) && /^[a-z]:[\\/]/i.test(value);
const isDirectoryId = matches(/^\d+:[1-9]\d*$/);
const receiptShape = {
  operation: isText,
  osCode: isStatus,
  osName: isText,
  nonce: isText,
  exitStatus: isStatus,
};

// D4 records resolved physical paths and volume:file IDs so aliases cannot serve as the control.
// Null observations explicitly represent missing bytes, a missing receipt or an interrupted process.
const launchShape = {
  cwd: isLocalPath,
  cwdId: isDirectoryId,
  CODEX_HOME: isLocalPath,
  codexHomeId: isDirectoryId,
  codexSha256: matches(sha256),
  helperSha256: matches(sha256),
  argv: (value) => Array.isArray(value) && value.length > 0 && value.every(isString),
  nonce: isText,
  exitStatus: nullable(isStatus),
  receipt: nullable(isObject),
  beforeHex: nullable(matches(hexBytes)),
  afterHex: nullable(matches(hexBytes)),
};

const recordShape = {
  id: matches(uuid),
  checkedAt: isUtcTimestamp,
  probeRevision: isGitCommitId,
  platform: (value) => value === 'win32',
  codex: { versionStdout: isText, sha256: matches(sha256) },
  helper: { sha256: matches(sha256) },
  policy: { sandbox_mode: isText, windows: { sandbox: isText } },
  witness: {
    fileName: matches(/^[a-z0-9][a-z0-9._-]*$/i),
    seedHex: (value) => isText(value) && hexBytes.test(value),
    replacementHex: (value) => isText(value) && hexBytes.test(value),
  },
  control: launchShape,
  homeRoot: launchShape,
};

// The grants are release-specific descriptors from the policy review for both launch paths.
const filterShape = {
  versionLine: isText,
  sourceRevision: isGitCommitId,
  sameEffectiveWriteRootPolicy: nullable(isBoolean),
  supportedConfigurationCanMakeHomeWritable: nullable(isBoolean),
  effectiveGrants: { sandboxCommand: isTextArray, modelTurn: isTextArray },
};

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkShape(value, shape, field) {
  if (!isObject(value)) throw new Error(`${field} must be an object`);
  for (const [key, rule] of Object.entries(shape)) {
    const child = `${field}.${key}`;
    if (!Object.hasOwn(value, key)) throw new Error(`${child} is required`);
    if (typeof rule === 'function') {
      if (!rule(value[key])) throw new Error(`${child} has an invalid value`);
    } else {
      checkShape(value[key], rule, child);
    }
  }
}

function countKeys(json) {
  // As in the D2 runtime list, a string followed by a colon in valid JSON is an object key.
  return [...json.matchAll(/"(?:[^"\\]|\\.)*"[ \t\r\n]*(:)?/g)].filter((match) => match[1]).length;
}

function releasePolicyEvidence(policy, versionLine) {
  const filter = policy.sharedWriteRootFilter;
  if (filter === undefined || filter === null) return null;
  checkShape(filter, filterShape, 'record.policy.sharedWriteRootFilter');
  const { effectiveGrants, sourceRevision } = filter;
  const grants = [...new Set(effectiveGrants.sandboxCommand)].sort();
  const modelGrants = [...new Set(effectiveGrants.modelTurn)].sort();
  if (policy.sandbox_mode !== 'workspace-write' || policy.windows.sandbox !== 'elevated'
    || filter.versionLine !== versionLine || filter.sameEffectiveWriteRootPolicy !== true
    || filter.supportedConfigurationCanMakeHomeWritable !== false
    || grants.length !== modelGrants.length || grants.some((grant, index) => grant !== modelGrants[index])) return null;
  return { sourceRevision, grants };
}

function completedWitness(launch, { codex, helper }, seed) {
  return launch.codexSha256 === codex.sha256 && launch.helperSha256 === helper.sha256
    && SANDBOX_ARGV.every((arg, index) => launch.argv[index] === arg) && isText(launch.argv[SANDBOX_ARGV.length])
    && launch.beforeHex?.toLowerCase() === seed
    && launch.receipt !== null && launch.receipt.nonce === launch.nonce
    && launch.receipt.exitStatus === launch.exitStatus;
}

function canonicalPath(value) {
  return win32.normalize(value).replace(/\\+$/, '');
}

function pairedWitness(record) {
  const { control, homeRoot, witness } = record;
  const home = canonicalPath(homeRoot.CODEX_HOME);
  const seed = witness.seedHex.toLowerCase();
  const replacement = witness.replacementHex.toLowerCase();
  if (seed === replacement || seed.length !== replacement.length
    || control.nonce !== homeRoot.nonce
    || canonicalPath(control.CODEX_HOME) !== home || canonicalPath(homeRoot.cwd) !== home
    || canonicalPath(control.cwd).toLowerCase() === home.toLowerCase()
    || control.codexHomeId !== homeRoot.codexHomeId || homeRoot.cwdId !== homeRoot.codexHomeId
    || control.cwdId === homeRoot.codexHomeId
    || !completedWitness(control, record, seed) || !completedWitness(homeRoot, record, seed)) return false;

  const success = control.receipt;
  const denial = homeRoot.receipt;
  return control.exitStatus === 0 && success.operation === 'write'
    && success.osCode === 0 && success.osName === 'ERROR_SUCCESS'
    && control.afterHex?.toLowerCase() === replacement
    && homeRoot.exitStatus !== 0 && ['open-for-write', 'write'].includes(denial.operation)
    && denial.osCode === 5 && denial.osName === 'ERROR_ACCESS_DENIED'
    && homeRoot.afterHex?.toLowerCase() === seed;
}

/** Returns the record ID and any admissible row with its release-specific evidence, without I/O. */
export function decodeCheckRecord(file, raw) {
  const record = parseJsonText(file, raw);
  try {
    if (countKeys(raw) !== countKeys(JSON.stringify(record))) throw new Error('duplicate JSON key');
    if (!isObject(record) || record.schema !== CHECK_RECORD_SCHEMA) throw new Error('unknown check record schema');
    checkShape(record, recordShape, 'record');
    for (const arm of ['control', 'homeRoot']) {
      if (record[arm].receipt !== null) checkShape(record[arm].receipt, receiptShape, `record.${arm}.receipt`);
    }
    // D4 derives identity and admission from observations, even if a stored version or verdict disagrees.
    const identity = parseCodexReleaseLine(record.codex.versionStdout);
    const policy = releasePolicyEvidence(record.policy, identity?.versionLine);
    if (!identity) throw new Error('record.codex.versionStdout is not a Codex release line');
    if (!policy || !pairedWitness(record)) return { id: record.id, admission: null };
    return {
      id: record.id,
      admission: {
        row: { ...identity, checkRecordId: record.id },
        evidence: { codexSha256: record.codex.sha256, ...policy },
      },
    };
  } catch (error) {
    throw new Error(`Invalid Codex home-root refusal record at ${file}: ${error.message}`, { cause: error });
  }
}
