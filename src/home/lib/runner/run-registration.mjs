/** Registers a run attempt under OW-098 D17/D18. */
import fs from 'node:fs';
import { writeStatus } from '../meta/run-state.mjs';
import { captureRepositoryIdentity, publishRepositoryIdentity } from './repository-identity.mjs';
import { newRunId, publishRunId } from './run-id.mjs';

export function registerRunAttempt({ runDir, repoRoot, status }) {
  // The caller reserves the folder. The status writer can create missing parents.
  fs.statSync(runDir);

  // Write startup status first so a dead launcher leaves an admissible folder.
  writeStatus(runDir, { ...status, repository_identity_expected: true });
  // Publishing the ID is the registration boundary. Capture and publish identity after it.
  const runId = newRunId();
  publishRunId(runDir, runId);
  publishRepositoryIdentity(runDir, captureRepositoryIdentity(repoRoot));
  return Object.freeze({ runId });
}
