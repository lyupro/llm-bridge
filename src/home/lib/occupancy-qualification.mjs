/** Tracks single-use, process-local occupancy storage qualifications for OW-098 D46. */
import { inspectOccupancyStorageWithChain } from './occupancy-volume.mjs';

export const OCCUPANCY_QUALIFICATION_MAX_AGE_MS = 15_000;

const monotonicNow = performance.now.bind(performance);
const registeredQualifications = new WeakSet();
const claimedQualifications = new WeakSet();

export async function qualifyOccupancyStorage(directory, { platform = process.platform, probes, now = monotonicNow } = {}) {
  const startedAt = now();
  const { result, chain } = await inspectOccupancyStorageWithChain(directory, { platform, probes });
  if (!result.ok || !chain?.length) {
    return { ok: false, reason: result.reason, evidence: result.evidence };
  }

  for (const entry of chain) Object.freeze(entry);
  const qualification = Object.freeze({
    root: result.evidence.path,
    platform,
    chain: Object.freeze(chain),
    startedAt,
  });
  registeredQualifications.add(qualification);
  return { ok: true, qualification };
}

export function claimOccupancyQualification(qualification) {
  if (!registeredQualifications.has(qualification)) {
    return { ok: false, reason: 'storage-unverified', detail: 'qualification-invalid' };
  }
  if (claimedQualifications.has(qualification)) {
    return { ok: false, reason: 'storage-unverified', detail: 'qualification-claimed' };
  }
  claimedQualifications.add(qualification);
  return { ok: true };
}

export function checkOccupancyQualificationAge(
  qualification,
  { now = monotonicNow, maxAgeMs = OCCUPANCY_QUALIFICATION_MAX_AGE_MS } = {},
) {
  if (!registeredQualifications.has(qualification)) {
    return { ok: false, reason: 'storage-unverified', detail: 'qualification-invalid' };
  }
  const ageMs = now() - qualification.startedAt;
  if (ageMs <= maxAgeMs) return { ok: true, ageMs };
  return { ok: false, reason: 'storage-unverified', detail: 'qualification-stale', ageMs };
}
