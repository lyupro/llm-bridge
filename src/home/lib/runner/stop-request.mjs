/** OW-098 D24 preserves the first stop request so repeated stops identify the same request to the owner. */
import path from 'node:path';
import {
  buildStopRequest, readStopRequest, STOP_REQUEST_VERSION, stopRequestBytes, stopRequestFile,
} from '../meta/run-stop-request.mjs';
import { PUBLISH_CONFLICT, publishRunBytesOnce } from '../publish-once.mjs';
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
