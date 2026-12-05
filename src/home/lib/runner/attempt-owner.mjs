/**
 * Replaces the OW-098 D22 owner record only under the held gate of the same recorded attempt,
 * because two closers that both saw the owner die must not both rewrite who may act.
 */
import path from 'node:path';
import { writeRunJsonAtomic } from '../atomic-json.mjs';
import {
  ATTEMPT_OWNER_FILE, ATTEMPT_OWNER_VERSION, buildAttemptOwnerV1, readAttemptOwner,
} from '../meta/run-attempt-owner.mjs';
import { recordedRunId } from './run-settlement-seal.mjs';

function refusal(reason) {
  return Object.assign(new Error(`Attempt owner replacement refused: ${reason}`), { code: 'EATTEMPTOWNER' });
}

export function replaceAttemptOwner(runDir, gate, next) {
  if (gate?.gated !== true) throw refusal('a held attempt gate is required');
  if (typeof gate.runDir !== 'string' || typeof runDir !== 'string' ||
      path.resolve(gate.runDir) !== path.resolve(runDir)) {
    throw refusal('gate directory does not match the run directory');
  }

  let runId;
  try {
    runId = recordedRunId(runDir);
  } catch (error) {
    throw refusal(error.message);
  }
  if (gate.runId !== runId) throw refusal('gate run ID does not match the recorded run ID');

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
