/** OW-098 D22 replays the frozen close in publication order after an interrupted closer. */
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { writeRunJsonAtomic } from '../atomic-json.mjs';
import { readRecordFact } from '../meta/record-fact.mjs';
import { writeStatus } from '../meta/run-state.mjs';
import { PUBLISH_CONFLICT, publishRunBytesOnce } from '../publish-once.mjs';
import { requireHeldAttemptGate } from './attempt-gate.mjs';
import { decideAttemptMarker } from './run-attempt-close.mjs';
import { closeRegisteredRunSettlement, recordSettlementClose } from './run-settlement-seal.mjs';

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

function applyStatusPatch(runDir, patch) {
  const file = path.join(runDir, 'status.json');
  const current = existingRecord(file) ?? {};
  const differences = Object.entries(patch).filter(([key, value]) =>
    !Object.hasOwn(current, key) || !isDeepStrictEqual(current[key], value));
  if (differences.length === 0) return;

  // D22 can advance a running status, while conflicting terminal evidence must survive for repair.
  const running = current.state === 'running' && !Object.hasOwn(current, 'status') &&
    !Object.hasOwn(current, 'finished_at');
  if (differences.some(([key]) => Object.hasOwn(current, key) && !(key === 'state' && running))) {
    throw conflict(file);
  }
  writeStatus(runDir, patch);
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
    const meta = existingRecord(metaFile);
    if (meta === null) writeRunJsonAtomic(metaFile, intent.verdict);
    else if (!isDeepStrictEqual(meta, intent.verdict)) throw conflict(metaFile);

    stage = 'status';
    applyStatusPatch(runDir, intent.statusPatch);

    stage = 'close';
    recordSettlementClose(runDir, intent.close);

    stage = 'reply';
    const { reply } = intent.close;
    publishRunBytesOnce(path.join(runDir, 'reply.txt'), Buffer.from(`${reply}\n`, 'utf8'));

    stage = 'seal';
    const { seal, settlement } = closeRegisteredRunSettlement(runDir, registrationResult, intent.close);
    return Object.freeze({ reply, seal, settlement });
  } catch (error) {
    throw Object.assign(new Error(error?.message ?? String(error), { cause: error }), { stage, code: error?.code });
  }
}
