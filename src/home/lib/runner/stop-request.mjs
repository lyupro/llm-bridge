/** OW-098 D24 preserves the first stop request for the active worker to accept under its attempt gate. */
import fs from 'node:fs';
import path from 'node:path';
import {
  buildStopRequest, readStopRequest, STOP_REQUEST_VERSION, stopRequestBytes, stopRequestFile,
} from '../meta/run-stop-request.mjs';
import { PUBLISH_CONFLICT, publishRunBytesOnce } from '../publish-once.mjs';
import { evidenceDenial } from './attempt-authority.mjs';
import { requireHeldAttemptGate } from './attempt-gate.mjs';

export function publishStopRequest(runDir, gate, { ownerGeneration, requestId, requestedAt }) {
  const runId = requireHeldAttemptGate(runDir, gate);
  const record = buildStopRequest({ version: STOP_REQUEST_VERSION, runId, ownerGeneration, requestId, requestedAt });
  const file = path.join(runDir, stopRequestFile(ownerGeneration));
  let existing = readStopRequest(runDir, ownerGeneration);
  if (existing.kind === 'absent') {
    try {
      const { outcome } = publishRunBytesOnce(file, stopRequestBytes(record));
      if (outcome === 'published') return { outcome, record };
    } catch (error) {
      if (error.code !== PUBLISH_CONFLICT) throw error;
    }
    existing = readStopRequest(runDir, ownerGeneration);
  }

  if (existing.kind === 'present' && existing.value.runId === runId) {
    return { outcome: 'existing', record: existing.value };
  }
  throw Object.assign(new Error(`Stop request conflict for ${file}`), { code: 'ESTOPREQUEST' });
}

export function acceptStopRequest(runDir, gate, { credential, observation, isChildActive }) {
  const runId = requireHeldAttemptGate(runDir, gate);
  const request = readStopRequest(runDir, credential.generation);
  if (request.kind === 'absent') return { accepted: false, reason: 'absent' };
  if (request.kind !== 'present') return { accepted: false, reason: `request-${request.kind}` };
  if (request.value.runId !== runId) return { accepted: false, reason: 'request-run-id-mismatch' };

  const denial = evidenceDenial(runDir, credential);
  if (denial !== null) return { accepted: false, reason: denial };
  try {
    if (fs.lstatSync(path.join(runDir, 'meta.json'), { throwIfNoEntry: false })) {
      return { accepted: false, reason: 'verdict-present' };
    }
  } catch {
    return { accepted: false, reason: 'verdict-unreadable' };
  }
  if (credential.role !== 'worker') return { accepted: false, reason: 'not-worker' };
  if (!isChildActive()) return { accepted: false, reason: 'child-inactive' };

  const requestId = request.value.requestId;
  const acceptedAt = new Date().toISOString();
  if (!observation.acceptOperatorStop({ requestId, acceptedAt })) {
    return { accepted: false, reason: 'trigger-already-observed' };
  }
  return { accepted: true, requestId, acceptedAt };
}
