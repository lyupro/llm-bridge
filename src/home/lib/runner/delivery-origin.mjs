/** Resolves and publishes one continuation's task-body delivery provenance (OW-098 D31). */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readEvents } from '../meta/events.mjs';
import { readRecordFact } from '../meta/record-fact.mjs';
import { readRunAttemptId, RUN_ID_SOURCE } from '../meta/run-attempt-id.mjs';
import { readRunSettlementRegistration } from '../meta/run-registration-reader.mjs';
import { IDENTITY_KEYS, isRepositoryIdentityV1, readRunRepositoryIdentity } from '../meta/run-repository-identity.mjs';
import { copyFields, isNullableSha256, parseRecordJsonBytes } from '../meta/run-settlement.mjs';
import { PUBLISH_CONFLICT, publishRunBytesOnce } from '../publish-once.mjs';
import { noteEvidencePublicationConflict } from './evidence-conflict.mjs';
import { isRunId } from './run-id.mjs';

export const DELIVERY_ORIGIN_FILE = 'delivery-origin.json';
const SEND_EVIDENCE_FILE = 'send-evidence.json';
const VERSION = 1;
const NOT_PROVEN = 'not_proven';
const KEYS = [
  'version', 'runId', 'predecessorRunId', 'originRunId', 'resumeLinkReason',
  'orderId', 'repositoryIdentity', 'threadId', 'originSendEvidenceSha256',
];

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;
const isSha256 = (value) => value !== null && isNullableSha256(value);
const invalid = (reason) => ({ kind: 'invalid', reason });
const notProven = (predecessorRunId, detail) => ({ kind: NOT_PROVEN, predecessorRunId, detail });
const proven = (predecessorRunId, originRunId, originSendEvidenceSha256) => ({
  kind: 'proven', predecessorRunId, originRunId, originSendEvidenceSha256,
});

function isValidRecord(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return false;
  const keys = Object.keys(record);
  if (keys.length !== KEYS.length || !KEYS.every((key, index) => keys[index] === key)) return false;
  const { version, runId, predecessorRunId, originRunId, resumeLinkReason,
    orderId, repositoryIdentity, threadId, originSendEvidenceSha256 } = record;
  if (version !== VERSION || !isRunId(runId) || !isNonEmptyString(orderId) ||
      !isRepositoryIdentityV1(repositoryIdentity) || !isNonEmptyString(threadId)) return false;
  if (resumeLinkReason === null) {
    return isRunId(predecessorRunId) && isRunId(originRunId) && isSha256(originSendEvidenceSha256);
  }
  return resumeLinkReason === NOT_PROVEN && (predecessorRunId === null || isRunId(predecessorRunId)) &&
    originRunId === null && originSendEvidenceSha256 === null;
}

export function readDeliveryOrigin(runDir) {
  const file = path.join(runDir, DELIVERY_ORIGIN_FILE);
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    // D31 permits fresh evidence only in the absence of an origin entry. A dangling entry is unreadable.
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      try {
        if (!fs.lstatSync(file, { throwIfNoEntry: false })) return invalid('missing');
      } catch (statError) {
        if (statError.code === 'ENOTDIR') return invalid('missing');
      }
    }
    return invalid('unreadable');
  }
  try {
    const record = parseRecordJsonBytes(bytes, DELIVERY_ORIGIN_FILE, 'Delivery origin');
    return isValidRecord(record) ? record : invalid('shape');
  } catch {
    return invalid('json');
  }
}

function matchesProvenance(actual, expected) {
  // An unsuccessful D17 capture cannot establish that two runs used the same repository.
  return isNonEmptyString(actual.orderId) && actual.orderId === expected.orderId && actual.repositoryIdentity.reason === null &&
    isDeepStrictEqual(actual.repositoryIdentity, expected.repositoryIdentity);
}

function resolveFreshOrigin(runDir, runId, expected) {
  const { session_id: threadId } = readEvents(runDir);
  if (!isNonEmptyString(threadId) || threadId !== expected.threadId) return notProven(runId, 'thread-mismatch');
  const file = path.join(runDir, SEND_EVIDENCE_FILE);
  const bytes = fs.readFileSync(file);
  const send = parseRecordJsonBytes(bytes, SEND_EVIDENCE_FILE, 'Send evidence');
  if (send?.version !== 1 || send.runId !== runId || send.outcome !== 'completed' ||
      !isSha256(send.stdinSha256) || !isSha256(send.taskBodySha256) || send.bodyIncludedAndWriteCompleted !== true) {
    return notProven(runId, 'send-evidence-does-not-prove-body-delivery');
  }
  return proven(runId, runId, createHash('sha256').update(bytes).digest('hex'));
}

export function resolveDeliveryOrigin({ predecessorDir, expected }) {
  let runId = null;
  try {
    const runIdFact = readRunAttemptId({ runDir: predecessorDir });
    if (runIdFact.source !== RUN_ID_SOURCE.RECORDED) {
      return notProven(null, `predecessor-id-${runIdFact.reason ?? runIdFact.source}`);
    }
    runId = runIdFact.runId;
    const statusFact = readRecordFact(path.join(predecessorDir, 'status.json'));
    const { markerFact, registration } = readRunSettlementRegistration({
      runDir: predecessorDir, statusFact, runIdFact,
    });
    if (markerFact.kind !== 'absent' && registration === null) {
      return notProven(runId, `predecessor-registration-${markerFact.kind}`);
    }
    const provenance = registration ?? {
      orderId: statusFact.value.order_id,
      repositoryIdentity: readRunRepositoryIdentity({ runDir: predecessorDir, statusFact }),
    };
    if (!matchesProvenance(provenance, expected)) return notProven(runId, 'predecessor-provenance-mismatch');

    const origin = readDeliveryOrigin(predecessorDir);
    if (origin.kind === 'invalid') {
      if (origin.reason === 'missing') return resolveFreshOrigin(predecessorDir, runId, expected);
      return notProven(runId, `predecessor-origin-${origin.reason}`);
    }
    if (origin.runId !== runId || !matchesProvenance(origin, expected) || origin.threadId !== expected.threadId) {
      return notProven(runId, 'predecessor-origin-binding-mismatch');
    }
    // D31 carries the original proof forward so archiving an ancestor cannot break the link.
    if (origin.resumeLinkReason === NOT_PROVEN) return notProven(runId, 'predecessor-origin-not-proven');
    return proven(runId, origin.originRunId, origin.originSendEvidenceSha256);
  } catch (error) {
    return notProven(runId, `${runId === null ? 'predecessor-id' : 'predecessor-evidence'}: ${error.message}`);
  }
}

export function deliveryOriginRecord({ expected, predecessorRunId, resolution }) {
  const hasProof = resolution.kind === 'proven';
  if (!hasProof && resolution.kind !== NOT_PROVEN) throw new TypeError('Invalid delivery origin resolution');
  const record = {
    version: VERSION,
    runId: expected.runId,
    predecessorRunId,
    originRunId: hasProof ? resolution.originRunId : null,
    resumeLinkReason: hasProof ? null : NOT_PROVEN,
    orderId: expected.orderId,
    repositoryIdentity: copyFields(expected.repositoryIdentity, IDENTITY_KEYS),
    threadId: expected.threadId,
    originSendEvidenceSha256: hasProof ? resolution.originSendEvidenceSha256 : null,
  };
  if (!isValidRecord(record)) throw new TypeError('Invalid delivery origin record');
  return record;
}

export function publishDeliveryOrigin({ runDir, record }) {
  const bytes = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
  try {
    return publishRunBytesOnce(path.join(runDir, DELIVERY_ORIGIN_FILE), bytes);
  } catch (error) {
    if (error.code !== PUBLISH_CONFLICT) throw error;
    noteEvidencePublicationConflict({ runDir, file: DELIVERY_ORIGIN_FILE, rejectedBytes: bytes, error });
    return { outcome: 'conflict' };
  }
}

export function recordDeliveryOrigin({ runDir, predecessorDir, expected }) {
  // D31 uses the continuation's historical identity from registration or its own identity file.
  const statusFact = readRecordFact(path.join(runDir, 'status.json'));
  const { markerFact, registration } = readRunSettlementRegistration({
    runDir, statusFact, runIdFact: readRunAttemptId({ runDir }),
  });
  if (markerFact.kind !== 'absent' && registration === null) {
    throw new Error(`Cannot bind delivery origin to continuation registration: ${markerFact.kind}`);
  }
  const evidence = {
    ...expected,
    repositoryIdentity: registration?.repositoryIdentity ?? readRunRepositoryIdentity({ runDir, statusFact }),
  };
  const resolution = resolveDeliveryOrigin({ predecessorDir, expected: evidence });
  const record = deliveryOriginRecord({ expected: evidence, predecessorRunId: resolution.predecessorRunId, resolution });
  const { outcome } = publishDeliveryOrigin({ runDir, record });
  if (outcome === 'conflict') return { ok: false, reason: 'conflict' };
  return { ok: true, record, outcome };
}
