/**
 * Replaces the OW-098 D22 owner record only under the held gate of the same recorded attempt,
 * because two closers that both saw the owner die must not both rewrite who may act.
 * OW-098 7.4j initializes the launcher owner before the attempt UUID becomes visible.
 */
import fs from 'node:fs';
import path from 'node:path';
import { writeRunJsonAtomic } from '../atomic-json.mjs';
import {
  ATTEMPT_OWNER_FILE, ATTEMPT_OWNER_VERSION, buildAttemptOwnerV1, readAttemptOwner,
} from '../meta/run-attempt-owner.mjs';
import { requireHeldAttemptGate, requireHeldUnpublishedAttemptGate } from './attempt-gate.mjs';

function refusal(reason) {
  return Object.assign(new Error(`Attempt owner replacement refused: ${reason}`), { code: 'EATTEMPTOWNER' });
}

export function replaceAttemptOwner(runDir, gate, next) {
  const runId = requireHeldAttemptGate(runDir, gate);
  const current = readAttemptOwner(runDir);
  let generation = 1;
  if (current.kind === 'present') {
    if (current.value.runId !== runId) throw refusal('owner record run ID does not match the recorded run ID');
    generation = current.value.generation + 1;
    if (generation - current.value.generation !== 1) throw refusal('owner generation cannot advance by exactly one');
  } else if (current.kind !== 'absent') {
    throw refusal(`owner record is ${current.kind}`);
  }

  const { owner, handoff, updatedAt } = next;
  const record = buildAttemptOwnerV1({ version: ATTEMPT_OWNER_VERSION, runId, generation, owner, handoff, updatedAt });
  writeRunJsonAtomic(path.join(runDir, ATTEMPT_OWNER_FILE), record);
  return record;
}

function initializationRefusal(reason) {
  return Object.assign(new Error(`Attempt owner initialization refused: ${reason}`), { code: 'EATTEMPTOWNER' });
}

export function initializeAttemptOwner(runDir, gate, { runId, owner, updatedAt }) {
  requireHeldUnpublishedAttemptGate(runDir, gate, runId);
  const file = path.join(runDir, ATTEMPT_OWNER_FILE);

  // OW-098 7.4j must preserve any existing entry because the atomic writer replaces the destination.
  let entry;
  try {
    entry = fs.lstatSync(file, { throwIfNoEntry: false });
  } catch (error) {
    throw initializationRefusal(error.message);
  }
  if (entry) throw initializationRefusal('owner record already exists');
  if (owner?.role !== 'launcher') throw initializationRefusal('initial owner must be a launcher');

  const record = buildAttemptOwnerV1({
    version: ATTEMPT_OWNER_VERSION, runId, generation: 1, owner, handoff: null, updatedAt,
  });
  writeRunJsonAtomic(file, record);
  return record;
}
