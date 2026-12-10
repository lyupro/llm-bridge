/** Detects and repairs interrupted OW-098 7.4h settlements from frozen attempt records. */
import fs from 'node:fs';
import path from 'node:path';
import { automaticChildMarker } from '../meta/pre-start.mjs';
import { readRecordFact } from '../meta/record-fact.mjs';
import { readRecoveryReservation } from '../meta/recovery-successor.mjs';
import { readAttemptOwner } from '../meta/run-attempt-owner.mjs';
import { attemptOwnerDeparture } from '../meta/run-liveness.mjs';
import { readSettlementClose, SETTLEMENT_CLOSE_FILE } from '../meta/run-settlement-close.mjs';
import { INTENT_PROOF_KIND, readSettlementIntent, SETTLEMENT_INTENT_FILE } from '../meta/run-settlement-intent.mjs';
import {
  isIsoTimestamp, parseSettlementBytes, RECOVERY_DISPOSITION, SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE,
} from '../meta/run-settlement.mjs';
import { IDENTITY_ALIVE, IDENTITY_DEAD, IDENTITY_FOREIGN } from '../process-identity.mjs';
import { PUBLISH_CONFLICT, publishRunBytesOnce } from '../publish-once.mjs';
import { requireHeldAttemptGate } from './attempt-gate.mjs';
import { isRecordedStatus } from './recorded-statuses.mjs';
import { decideAttemptMarker } from './run-attempt-close.mjs';
import { collectRunSettlementFacts } from './run-settlement-facts.mjs';
import { recordedRunId, sealRunSettlement } from './run-settlement-seal.mjs';
import { applySettlementIntent, preflightSettlementIntent } from './settlement-intent-apply.mjs';
import { repairReceiptFromSeal } from './settlement-repair-seal.mjs';

const VERDICT_FILE = 'meta.json';
const FINAL_STATES = new Set(['finished', 'failed', 'aborted_pre_start', 'abandoned']);

function firstEntry(runDir, candidates) {
  for (const [file, kind] of candidates) {
    try {
      if (fs.lstatSync(path.join(runDir, file), { throwIfNoEntry: false })) return { kind };
    } catch {
      // An unreadable entry cannot prove absence and must fence lower-priority evidence.
      return { kind, unreadable: true };
    }
  }
  return { kind: 'none' };
}

const repairEntries = [
  [SETTLEMENT_SEAL_FILE, 'seal-only'],
  [SETTLEMENT_INTENT_FILE, 'intent'],
  [SETTLEMENT_FILE, 'receipted'],
  [SETTLEMENT_CLOSE_FILE, 'close'],
  [VERDICT_FILE, 'verdict-only'],
];
const detectionEntries = [[SETTLEMENT_FILE, 'receipted'], ...repairEntries.filter(([, kind]) => kind !== 'receipted')];

export function detectSettlementRepair(runDir) {
  if (decideAttemptMarker(runDir).marker !== 'marked') return Object.freeze({ kind: 'none' });
  const { kind, unreadable } = firstEntry(runDir, detectionEntries);
  return Object.freeze({ kind: unreadable ? 'none' : kind });
}

export function hasPendingIntent(runDir) {
  const intent = readSettlementIntent(runDir);
  if (intent.kind === 'absent') {
    // D22 requires proof of absence because a dangling entry can also return ENOENT.
    if (fs.lstatSync(path.join(runDir, SETTLEMENT_INTENT_FILE), { throwIfNoEntry: false })) {
      throw new Error('intent-unreadable');
    }
    return false;
  }
  if (intent.kind !== 'present') throw new Error(`intent-${intent.kind}`);

  const sealFile = path.join(runDir, SETTLEMENT_SEAL_FILE);
  try {
    if (!fs.lstatSync(sealFile, { throwIfNoEntry: false })) return true;
    const { runId } = parseSettlementBytes(fs.readFileSync(sealFile));
    if (runId !== recordedRunId(runDir)) throw new Error('runId does not match the recorded run ID');
    return false;
  } catch (error) {
    throw new Error(`seal-unreadable: ${error.message}`, { cause: error });
  }
}

function refused(reason) {
  return Object.freeze({ outcome: 'refused', reason });
}

function writerDeferral(owner, identityOptions) {
  const identity = attemptOwnerDeparture(owner, identityOptions);
  if (identity === IDENTITY_ALIVE) return Object.freeze({ outcome: 'deferred', reason: 'writer-alive' });
  if (identity !== IDENTITY_DEAD && identity !== IDENTITY_FOREIGN) {
    return Object.freeze({ outcome: 'deferred', reason: 'writer-unverified' });
  }
  return null;
}

function namesOtherRun(record, runId) {
  return ['runId', 'run_id'].some((key) => Object.hasOwn(record, key) && record[key] !== runId);
}

function recoveryAgrees(runDir, status, { disposition, childRunId, reason }) {
  // An automatic child carries a parent marker in the same field as a parent's reservation.
  if (!automaticChildMarker(status)) {
    const reservation = readRecoveryReservation(path.dirname(runDir), path.basename(runDir));
    const claimsReservation = disposition === RECOVERY_DISPOSITION.reserved;
    if (reservation.state === 'invalid') return false;
    if (claimsReservation !== (reservation.state === 'valid')) return false;
    if (claimsReservation && reservation.childRunId !== childRunId) return false;
  }
  return !Object.hasOwn(status, 'recovery_refused') ||
    (disposition === RECOVERY_DISPOSITION.refused && status.recovery_refused?.reason === reason &&
      isIsoTimestamp(status.recovery_refused.at));
}

function readCloseEvidence(runDir, runId) {
  const { marker, registrationResult } = decideAttemptMarker(runDir);
  const registration = registrationResult?.registration;
  if (marker !== 'marked' || registration.runId !== runId) return refused('registration-invalid');

  const close = readSettlementClose(runDir);
  if (close.kind !== 'present' || close.value.runId !== runId) return refused('close-invalid');

  const verdict = readRecordFact(path.join(runDir, VERDICT_FILE));
  if (verdict.kind !== 'present' || namesOtherRun(verdict.value, runId) ||
      !isRecordedStatus(verdict.value.status) || !isIsoTimestamp(verdict.value.finished_at)) {
    return refused('verdict-invalid');
  }
  const status = readRecordFact(path.join(runDir, 'status.json'));
  if (status.kind !== 'present' || namesOtherRun(status.value, runId)) return refused('status-invalid');
  const final = status.value;
  if (!FINAL_STATES.has(final.state)) return refused('status-not-final');
  if (!isRecordedStatus(final.status) || !isIsoTimestamp(final.finished_at)) return refused('status-invalid');
  if (final.status !== verdict.value.status || final.finished_at !== verdict.value.finished_at ||
      final.finished_at !== close.value.finishedAt) return refused('records-disagree');
  if (!recoveryAgrees(runDir, final, close.value.recoveryDecision)) return refused('recovery-disagree');

  return { registration, close: close.value, verdictStatus: verdict.value.status };
}

function inspectReply(file, bytes) {
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return bytes === null ? 'ready' : 'missing';
    if (bytes !== null && fs.readFileSync(file).equals(bytes)) return 'ready';
  } catch {
    // A dangling or unreadable reply cannot be replaced with a fresh publication.
  }
  return 'conflict';
}

function repairFromClose(runDir, gate, runId, identityOptions) {
  const evidence = readCloseEvidence(runDir, runId);
  if (evidence.reason !== undefined) return evidence;

  const owner = readAttemptOwner(runDir);
  if (owner.kind !== 'present' || owner.value.runId !== runId) return refused('owner-invalid');
  const deferral = writerDeferral(owner.value.owner, identityOptions);
  if (deferral !== null) return deferral;

  const { registration, close, verdictStatus } = evidence;
  const replyFile = path.join(runDir, 'reply.txt');
  const replyBytes = close.reply === null ? null : Buffer.from(`${close.reply}\n`, 'utf8');
  const replyState = inspectReply(replyFile, replyBytes);
  if (replyState === 'conflict') return refused('reply-conflict');

  const facts = collectRunSettlementFacts(runDir, { registration, ...close });
  if (facts.outcome !== verdictStatus) return refused('records-disagree');
  if (replyState === 'missing') {
    try {
      publishRunBytesOnce(replyFile, replyBytes);
    } catch (error) {
      if (error.code !== PUBLISH_CONFLICT) throw error;
      return refused('reply-conflict');
    }
  }
  sealRunSettlement(runDir, facts);
  const receipt = repairReceiptFromSeal(runDir, gate);
  return receipt.outcome === 'receipted' || receipt.outcome === 'already_receipted'
    ? Object.freeze({ outcome: 'settled' })
    : receipt;
}

function ownsSavedIntent(record, intent) {
  if (record.runId !== intent.runId || record.generation !== intent.ownerGeneration) return false;
  const { owner } = record;
  const { proof } = intent;
  // OW-098 D22's proof names the previous owner, while D24's proof names the worker that saved the intent.
  if (proof.kind === INTENT_PROOF_KIND.owner_gone) return owner.role === 'closer';
  return owner.role === proof.ownerRole && owner.pid === proof.ownerPid &&
    owner.processStartedAt === proof.ownerProcessStartedAt;
}

function repairFromIntent(runDir, gate, runId, identityOptions) {
  const saved = readSettlementIntent(runDir);
  if (saved.kind !== 'present' || saved.value.runId !== runId) return refused('intent-invalid');
  const intent = saved.value;

  const owner = readAttemptOwner(runDir);
  if (owner.kind !== 'present' || !ownsSavedIntent(owner.value, intent)) return refused('intent-owner-mismatch');
  const deferral = writerDeferral(owner.value.owner, identityOptions);
  if (deferral !== null) return deferral;

  const preflight = preflightSettlementIntent(runDir, intent);
  if (!preflight.ok) {
    return Object.freeze({ outcome: 'refused', reason: 'intent-prefix-conflict', stage: preflight.stage });
  }

  applySettlementIntent(runDir, gate, intent);
  const receipt = repairReceiptFromSeal(runDir, gate);
  return receipt.outcome === 'receipted' || receipt.outcome === 'already_receipted'
    ? Object.freeze({ outcome: 'settled', proof: intent.proof.kind })
    : receipt;
}

export function repairSettlementUnderGate(runDir, gate, { identityOptions } = {}) {
  const runId = requireHeldAttemptGate(runDir, gate);
  const { kind, unreadable } = firstEntry(runDir, repairEntries);
  switch (kind) {
    case 'seal-only':
    case 'receipted':
      return repairReceiptFromSeal(runDir, gate);
    case 'intent':
      return unreadable ? refused('intent-invalid') : repairFromIntent(runDir, gate, runId, identityOptions);
    case 'close':
      return unreadable ? refused('close-invalid') : repairFromClose(runDir, gate, runId, identityOptions);
    case 'verdict-only':
      return refused(unreadable ? 'verdict-invalid' : 'close-facts-missing');
    default:
      return Object.freeze({ outcome: 'none' });
  }
}
