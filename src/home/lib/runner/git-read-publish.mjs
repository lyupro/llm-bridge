/** Publishes the canonical Git-read binding for the worker to verify under Plan_85 D32 and D33. */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeRunBytesAtomic } from '../atomic-json.mjs';
import { directoryDigest } from '../kernel-lock.mjs';
import { GIT_READ_PROTOCOL, decodeBindingRecord, encodeBindingRecord } from './git-binding.mjs';

export const GIT_READ_RECORD_FILE = 'git-evidence-binding.json';
export const GIT_READ_EXPIRY_GRACE_MINUTES = 10;
export const GIT_READ_EXPIRY_FALLBACK_MINUTES = 240;

export function publishGitReadBinding({ runDir, grant, agent, phase, repoRoot, budgetMinutes, now, homeRoot, expectedHomeId }) {
  if (grant === null) return null;

  const homeId = directoryDigest(homeRoot);
  if (homeId === null) throw new Error(`Git-read binding home does not exist: ${homeRoot}`);
  if (typeof expectedHomeId === 'string' && expectedHomeId !== homeId) {
    throw new Error(`Git-read binding home id mismatch: preflight ${JSON.stringify(expectedHomeId)}, binding ${JSON.stringify(homeId)}`);
  }

  // D33 keeps a binding finite even when the launch has no deadline.
  const expiryMinutes = Number.isFinite(budgetMinutes) && budgetMinutes > 0
    ? budgetMinutes + GIT_READ_EXPIRY_GRACE_MINUTES
    : GIT_READ_EXPIRY_FALLBACK_MINUTES;
  const expiresAt = new Date(new Date(now ?? NaN).getTime() + expiryMinutes * 60_000).toISOString();
  const launchId = randomBytes(16).toString('hex');
  const { bytes, digest } = encodeBindingRecord({
    protocolVersion: GIT_READ_PROTOCOL,
    launchId,
    homeId,
    superproject: fs.realpathSync.native(repoRoot),
    role: agent,
    phase: phase ?? null,
    grant,
    expiresAt,
  });

  // D32 gives the worker a digest of the bytes confirmed on disk before activation.
  const recordFile = path.resolve(runDir, GIT_READ_RECORD_FILE);
  writeRunBytesAtomic(recordFile, bytes);
  const record = decodeBindingRecord(fs.readFileSync(recordFile), digest);
  if (typeof record === 'string') throw new Error(`Git-read binding publication failed verification: ${record}`);

  return { launchId, digest, recordFile, expiresAt };
}
