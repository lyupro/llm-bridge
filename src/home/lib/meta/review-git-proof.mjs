/** Plan_85 D41 requires runner proof of complete Git evidence before a review can pass. */

import { answerRuleMessage } from '../answer-rules.mjs';

const operations = new Set(['status', 'diff-head', 'diff-base', 'show', 'log']);
const proofKeys = ['version', 'required', 'missing', 'capture_lost', 'delivery', 'delivered'];
const deliveryKeys = ['operation', 'output_bytes', 'output_sha256'];

function boundedText(value, limit) {
  return typeof value === 'string'
    ? value.slice(0, limit).replace(/\s+/gu, ' ').trim() || 'unknown'
    : 'unknown';
}

function operationList(operations) {
  const first = operations.slice(0, 5).map((name) => boundedText(name, 32)).join(', ');
  return operations.length > 5 ? `${first} +${operations.length - 5}` : first;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value, keys) {
  return Reflect.ownKeys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function uniqueSubset(list, allowed) {
  if (!Array.isArray(list) || list.length > allowed.size) return null;
  const values = new Set();
  for (let index = 0; index < list.length; index += 1) {
    const value = list[index];
    if (!Object.hasOwn(list, index) || !allowed.has(value) || values.has(value)) return null;
    values.add(value);
  }
  return values;
}

function reportedGap({ required, missing, capture_lost, delivery }) {
  if (capture_lost !== null) {
    const unproven = missing.length ? missing : required;
    return `capture lost (${boundedText(capture_lost, 80)}). Unproven ${operationList(unproven)}`;
  }
  if (missing.length) return `unproven ${operationList(missing)}`;
  if (delivery !== 'verified') return `delivery unverified for ${operationList(required)}`;
  return null;
}

function legacyGap(evidence) {
  if (!Array.isArray(evidence.required) || evidence.required.length === 0 || !Array.isArray(evidence.missing)) {
    return 'no runner evidence';
  }
  // Plan_85 D44 (6) lands the reader first. Preserve the old producer's diagnostics while rejecting a bare claim of delivery.
  return reportedGap(evidence) ?? 'legacy evidence cannot verify delivery';
}

function versionTwoGap(evidence) {
  const malformed = 'malformed runner evidence';
  if (!hasExactKeys(evidence, proofKeys)) return malformed;
  const { required, missing, capture_lost, delivery, delivered } = evidence;
  const requiredOperations = uniqueSubset(required, operations);
  if (!requiredOperations?.size) return malformed;
  const missingOperations = uniqueSubset(missing, requiredOperations);
  if (missingOperations === null ||
      (capture_lost !== null && (typeof capture_lost !== 'string' || capture_lost.length === 0)) ||
      (delivery !== 'verified' && delivery !== 'unverified') || !Array.isArray(delivered)) return malformed;

  // Plan_85 D44 (6) requires valid evidence for each claimed delivery before interpreting runner diagnostics.
  const deliveredOperations = new Set();
  for (let index = 0; index < delivered.length; index += 1) {
    const entry = delivered[index];
    if (!Object.hasOwn(delivered, index) || !isPlainObject(entry) || !hasExactKeys(entry, deliveryKeys)) return malformed;
    const { operation, output_bytes, output_sha256 } = entry;
    if (!requiredOperations.has(operation) || deliveredOperations.has(operation) ||
        !Number.isSafeInteger(output_bytes) || output_bytes < 0 ||
        typeof output_sha256 !== 'string' || output_sha256.length !== 64 ||
        !/^[0-9a-f]{64}$/u.test(output_sha256)) return malformed;
    deliveredOperations.add(operation);
  }

  const requiredList = [...requiredOperations];
  const gap = reportedGap({ required: requiredList, missing: [...missingOperations], capture_lost, delivery });
  if (gap !== null) return gap;
  const absent = requiredList.filter((operation) => !deliveredOperations.has(operation));
  return absent.length ? `delivery proof incomplete for ${operationList(absent)}` : null;
}

export function reviewGitProofGap(evidence) {
  let cause = 'no runner evidence';
  if (isPlainObject(evidence)) {
    if (evidence.version === 1) cause = legacyGap(evidence);
    if (evidence.version === 2) cause = versionTwoGap(evidence);
  }
  if (cause === null) return null;
  return {
    key: 'git-evidence-unavailable',
    reason: answerRuleMessage('codex-review', 'git-evidence-unavailable', { cause }),
  };
}
