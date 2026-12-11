/**
 * Registers run attempts under OW-098 D17/D18.
 * readSettlementMarking reads the current installed config for the D25 opt-in.
 * registerAttempt dispatches to the registrar selected by that decision.
 */
import fs from 'node:fs';
import path from 'node:path';
import { applyLiveCatalogChange } from '../live-catalog-publish.mjs';
import { readLiveCatalogActivation } from '../live-catalog.mjs';
import { SETTLEMENT_MARKER_GENERATION } from '../meta/run-classification.mjs';
import { SETTLEMENT_GENERATION_STATUS_KEY } from '../meta/run-registration-reader.mjs';
import { buildRunRegistrationV1, RUN_REGISTRATION_FILE, RUN_REGISTRATION_VERSION, runRegistrationBytes } from '../meta/run-registration-record.mjs';
import { writeStatus } from '../meta/run-state.mjs';
import { publishRunBytesOnce } from '../publish-once.mjs';
import { readRunConfig } from '../run-config.mjs';
import { acquireAttemptGate } from './attempt-gate.mjs';
import { initializeAttemptOwner } from './attempt-owner.mjs';
import { captureRepositoryIdentity, publishRepositoryIdentity } from './repository-identity.mjs';
import { newRunId, publishRunId } from './run-id.mjs';
import { settlementCapability } from './settlement-capability.mjs';

export function readSettlementMarking() {
  return readRunConfig().settlementMarking === true;
}

export async function registerAttempt({
  marking, runDir, repoRoot, status, registration, owner,
  platform = process.platform, now = () => new Date(), acquireCatalogLock, ...seams
}) {
  const runId = newRunId();
  const projectDir = path.dirname(runDir);
  const root = path.dirname(projectDir);
  // OW-116 keeps legacy roots independent of catalog lock availability.
  if (readLiveCatalogActivation(root).coverage !== 'legacy') {
    fs.statSync(runDir);
    const locator = `${path.basename(projectDir)}/${path.basename(runDir)}`;
    const result = await applyLiveCatalogChange(root, {
      kind: 'enroll', locator, registrationIdentity: runId,
    }, { acquireLock: acquireCatalogLock });
    if (!result.applied && result.coverage !== 'legacy') {
      throw Object.assign(new Error(`Could not enroll ${locator} in the live catalog: ${result.reason}`), {
        code: 'ELIVECATALOG',
      });
    }
  }

  if (marking === true) {
    return registerMarkedRunAttempt({ runDir, runId, repoRoot, status, registration, owner, platform, now }, seams);
  }
  return registerRunAttempt({ runDir, runId, repoRoot, status });
}

export function registerRunAttempt({ runDir, runId = newRunId(), repoRoot, status }) {
  // The caller reserves the folder. The status writer can create missing parents.
  fs.statSync(runDir);

  // Write startup status first so a dead launcher leaves an admissible folder.
  writeStatus(runDir, { ...status, repository_identity_expected: true });
  // Publishing the ID is the registration boundary. Capture and publish identity after it.
  publishRunId(runDir, runId);
  publishRepositoryIdentity(runDir, captureRepositoryIdentity(repoRoot));
  return Object.freeze({ runId });
}

export async function registerMarkedRunAttempt({
  runDir, runId = newRunId(), repoRoot, status, registration, owner, platform, now,
}, { afterStep, link } = {}) {
  const { supported, reason } = settlementCapability({ runDir, platform }, { link });
  if (!supported) {
    registerRunAttempt({ runDir, runId, repoRoot, status });
    return Object.freeze({ runId, marked: false, reason });
  }

  writeStatus(runDir, {
    ...status,
    repository_identity_expected: true,
    [SETTLEMENT_GENERATION_STATUS_KEY]: SETTLEMENT_MARKER_GENERATION,
  });
  await afterStep?.('status');

  const repositoryIdentity = captureRepositoryIdentity(repoRoot);
  const record = buildRunRegistrationV1({
    ...registration,
    version: RUN_REGISTRATION_VERSION,
    runId,
    settlementGeneration: SETTLEMENT_MARKER_GENERATION,
    registeredAt: now().toISOString(),
    repositoryIdentity,
  });
  // D19 requires immutable marker evidence before publishing the strict D18 UUID record.
  publishRunBytesOnce(path.join(runDir, RUN_REGISTRATION_FILE), runRegistrationBytes(record));
  await afterStep?.('registration');

  const gate = await acquireAttemptGate({ runDir, runId, role: 'launcher', platform });
  if (!gate.gated) {
    throw Object.assign(new Error(`Could not acquire the launcher gate for ${runId}`), { code: 'EATTEMPTGATE' });
  }
  try {
    initializeAttemptOwner(runDir, gate, {
      runId,
      owner: { ...owner, role: 'launcher' },
      updatedAt: now().toISOString(),
    });
    await afterStep?.('owner');

    publishRunId(runDir, runId);
    await afterStep?.('id');
    publishRepositoryIdentity(runDir, repositoryIdentity);
  } finally {
    await gate.release();
  }
  return Object.freeze({ runId, marked: true });
}
