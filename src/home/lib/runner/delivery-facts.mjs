/** Derives v2 delivery claims and their diagnostics solely from attempt-local evidence (OW-098 D31/D33). */
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readRecordFact } from '../meta/record-fact.mjs';
import { GAP_REASON } from '../meta/run-settlement.mjs';
import { INTEGRITY_REJECTED } from '../meta/run-settlement-v2.mjs';
import { DELIVERY_ORIGIN_FILE, readDeliveryOrigin } from './delivery-origin.mjs';
import { readEvidenceConflict } from './evidence-conflict.mjs';
import { SEND_EVIDENCE_FILE, readSendEvidence } from './send-evidence.mjs';

function conflictReason(runDir, file) {
  const { kind } = readEvidenceConflict({ runDir, file });
  if (kind === 'recorded') return 'publication-conflict';
  return kind === 'invalid' ? 'invalid-conflict-record' : null;
}

function inspectSend(runDir, runId, continuation) {
  const conflict = conflictReason(runDir, SEND_EVIDENCE_FILE);
  if (conflict !== null) return { rejection: conflict };
  const { kind, reason, record } = readSendEvidence(runDir);
  if (kind === 'invalid') return { rejection: reason };
  if (kind === 'absent') return { missing: true };
  if (record.runId !== runId) return { rejection: 'run-id-mismatch' };
  if (continuation && record.taskBodySha256 !== null) return { rejection: 'task-body-on-continuation' };
  return { record };
}

function frozenThread(runDir) {
  const file = path.join(runDir, 'worker.json');
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return null;
    const threadId = readRecordFact(file).value?.resume?.thread_id;
    return typeof threadId === 'string' && threadId.trim() ? threadId : null;
  } catch {
    return null;
  }
}

function readLocalOrigin(runDir) {
  let entry;
  try {
    entry = fs.lstatSync(path.join(runDir, DELIVERY_ORIGIN_FILE), { throwIfNoEntry: false });
  } catch {
    return { kind: 'invalid', reason: 'unreadable' };
  }
  if (!entry) return { kind: 'invalid', reason: 'missing' };
  return entry.isFile() ? readDeliveryOrigin(runDir) : { kind: 'invalid', reason: 'unreadable' };
}

function inspectOrigin(runDir, registration, continuation) {
  const conflict = conflictReason(runDir, DELIVERY_ORIGIN_FILE);
  if (conflict !== null) return { rejection: conflict };
  const origin = readLocalOrigin(runDir);
  if (origin.kind === 'invalid' && origin.reason === 'missing') return {};
  if (!continuation) return { rejection: 'origin-on-fresh-attempt' };
  if (origin.kind === 'invalid') return { rejection: origin.reason };
  if (origin.runId !== registration.runId) return { rejection: 'run-id-mismatch' };
  if (origin.orderId !== registration.orderId) return { rejection: 'order-id-mismatch' };
  if (!isDeepStrictEqual(origin.repositoryIdentity, registration.repositoryIdentity)) {
    return { rejection: 'repository-identity-mismatch' };
  }
  const threadId = frozenThread(runDir);
  if (threadId !== null && threadId !== origin.threadId) return { rejection: 'thread-id-mismatch' };
  // D31 inherits the local record even without worker metadata, for example before worker publication.
  return { record: origin, threadUnreadable: threadId === null };
}

export function collectDeliveryFacts(runDir, { registration, continuation, preStartRefused }) {
  const send = inspectSend(runDir, registration.runId, continuation);
  const origin = inspectOrigin(runDir, registration, continuation);
  const rejected = [];
  if (send.rejection) rejected.push({ file: SEND_EVIDENCE_FILE, reason: send.rejection });
  if (origin.rejection) rejected.push({ file: DELIVERY_ORIGIN_FILE, reason: origin.rejection });

  const stdinSha256 = send.record?.stdinSha256 ?? null;
  let reason = stdinSha256 === null ? GAP_REASON.not_captured : null;
  if (send.rejection) reason = INTEGRITY_REJECTED;
  // D29 requires the closer's pre-start refusal, carried by the frozen close on repair.
  if (send.missing && preStartRefused) reason = GAP_REASON.not_attempted;

  const resumedFromRunId = origin.record?.originRunId ?? null;
  let resumeLinkReason = continuation && resumedFromRunId === null ? GAP_REASON.not_proven : null;
  if (origin.rejection) resumeLinkReason = INTEGRITY_REJECTED;

  return {
    delivery: {
      stdinSha256,
      taskBodySha256: send.record?.taskBodySha256 ?? null,
      bodyIncludedAndWriteCompleted: send.record?.bodyIncludedAndWriteCompleted ?? null,
      resumedFromRunId,
      resumeLinkReason,
      reason,
    },
    rejected,
    threadUnreadable: origin.threadUnreadable === true,
  };
}
