/** OW-098 D22 checks and replays the frozen close after an interrupted settlement. */
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { writeRunJsonAtomic } from '../atomic-json.mjs';
import { readRecordFact } from '../meta/record-fact.mjs';
import {
  buildSettlementCloseV1, readSettlementClose, SETTLEMENT_CLOSE_FILE, SETTLEMENT_CLOSE_VERSION, settlementCloseBytes,
} from '../meta/run-settlement-close.mjs';
import { SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE } from '../meta/run-settlement.mjs';
import { writeStatus } from '../meta/run-state.mjs';
import { PUBLISH_CONFLICT, publishRunBytesOnce } from '../publish-once.mjs';
import { requireHeldAttemptGate } from './attempt-gate.mjs';
import { decideAttemptMarker } from './run-attempt-close.mjs';
import { closeRegisteredRunSettlement, readValidatedSettlement, recordSettlementClose } from './run-settlement-seal.mjs';

function existingRecord(file) {
  const fact = readRecordFact(file);
  if (fact.kind === 'present') return fact.value;
  // An ENOENT read can also mean a dangling entry. D22 may only write to a proven absence.
  if (fact.kind === 'absent' && !fs.lstatSync(file, { throwIfNoEntry: false })) return null;
  throw conflict(file);
}

function conflict(file) {
  return Object.assign(new Error(`Publication conflict for ${file}`), { code: PUBLISH_CONFLICT });
}

function verdictPending(file, current, verdict) {
  if (current === null) return true;
  if (!isDeepStrictEqual(current, verdict)) throw conflict(file);
  return false;
}

function statusPatchPending(file, current, patch) {
  const differences = Object.entries(patch).filter(([key, value]) =>
    !Object.hasOwn(current, key) || !isDeepStrictEqual(current[key], value));
  if (differences.length === 0) return false;

  // D22 can advance a running status, while conflicting terminal evidence must survive for repair.
  const running = current.state === 'running' && !Object.hasOwn(current, 'status') &&
    !Object.hasOwn(current, 'finished_at');
  if (differences.some(([key]) => Object.hasOwn(current, key) && !(key === 'state' && running))) {
    throw conflict(file);
  }
  return true;
}

function checkRunId(file, runId, ...records) {
  if (records.some((record) => record !== null && ['runId', 'run_id'].some((key) =>
    Object.hasOwn(record, key) && record[key] !== runId))) throw conflict(file);
}

function requirePublicationMatch(file, existing, expected) {
  if (!existing.equals(expected)) throw conflict(file);
}

function replyBytes(reply) {
  return reply === null ? null : Buffer.from(`${reply}\n`, 'utf8');
}

function replyPending(file, expected) {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return expected !== null;
  if (expected === null) throw conflict(file);
  requirePublicationMatch(file, fs.readFileSync(file), expected);
  return false;
}

function closePending(runDir, intent) {
  const file = path.join(runDir, SETTLEMENT_CLOSE_FILE);
  const close = readSettlementClose(runDir);
  if (close.kind === 'absent' && !fs.lstatSync(file, { throwIfNoEntry: false })) return true;
  if (close.kind !== 'present') throw conflict(file);
  const expected = buildSettlementCloseV1({
    version: SETTLEMENT_CLOSE_VERSION, runId: intent.runId, ...intent.close,
  });
  requirePublicationMatch(file, close.bytes, settlementCloseBytes(expected));
  return false;
}

export function preflightSettlementIntent(runDir, intent) {
  const missing = [];
  let stage = 'verdict';
  try {
    const metaFile = path.join(runDir, 'meta.json');
    const meta = existingRecord(metaFile);
    checkRunId(metaFile, intent.runId, meta, intent.verdict);
    if (verdictPending(metaFile, meta, intent.verdict)) missing.push(stage);

    stage = 'status';
    const statusFile = path.join(runDir, 'status.json');
    const status = existingRecord(statusFile) ?? {};
    checkRunId(statusFile, intent.runId, status, intent.statusPatch);
    if (statusPatchPending(statusFile, status, intent.statusPatch)) missing.push(stage);

    stage = 'close';
    if (closePending(runDir, intent)) missing.push(stage);

    stage = 'reply';
    if (replyPending(path.join(runDir, 'reply.txt'), replyBytes(intent.close.reply))) missing.push(stage);

    stage = 'seal';
    // D20 makes the first valid seal final even when the evidence has changed.
    const seal = readValidatedSettlement(runDir, path.join(runDir, SETTLEMENT_SEAL_FILE));
    if (seal === null) missing.push(stage);

    stage = 'receipt';
    const receiptFile = path.join(runDir, SETTLEMENT_FILE);
    const receipt = readValidatedSettlement(runDir, receiptFile);
    if (receipt === null) missing.push(stage);
    else if (seal === null) throw conflict(receiptFile);
    else requirePublicationMatch(receiptFile, receipt, seal);
    return Object.freeze({ ok: true, missing: Object.freeze(missing) });
  } catch (error) {
    return Object.freeze({ ok: false, stage, reason: error.message });
  }
}

export function applySettlementIntent(runDir, gate, intent) {
  let stage = 'gate';
  try {
    const runId = requireHeldAttemptGate(runDir, gate);
    stage = 'run-id';
    if (intent?.runId !== runId) throw new Error('intent.runId does not match the recorded run ID');

    stage = 'registration';
    const { marker, registrationResult } = decideAttemptMarker(runDir);
    if (marker !== 'marked') throw new Error(`Settlement registration is ${marker}`);

    stage = 'verdict';
    const metaFile = path.join(runDir, 'meta.json');
    if (verdictPending(metaFile, existingRecord(metaFile), intent.verdict)) writeRunJsonAtomic(metaFile, intent.verdict);

    stage = 'status';
    const statusFile = path.join(runDir, 'status.json');
    if (statusPatchPending(statusFile, existingRecord(statusFile) ?? {}, intent.statusPatch)) {
      writeStatus(runDir, intent.statusPatch);
    }

    stage = 'close';
    recordSettlementClose(runDir, intent.close);

    stage = 'reply';
    const { reply } = intent.close;
    const replyFile = path.join(runDir, 'reply.txt');
    const bytes = replyBytes(reply);
    if (bytes === null) replyPending(replyFile, bytes);
    else publishRunBytesOnce(replyFile, bytes);

    stage = 'seal';
    const { seal, settlement } = closeRegisteredRunSettlement(runDir, registrationResult, intent.close);
    return Object.freeze({ reply, seal, settlement });
  } catch (error) {
    throw Object.assign(new Error(error?.message ?? String(error), { cause: error }), { stage, code: error?.code });
  }
}
