/** Tracks single-use, process-local occupancy storage qualifications for OW-098 D46. */
import { inspectOccupancyStorageWithChain } from './occupancy-volume.mjs';

export const OCCUPANCY_QUALIFICATION_MAX_AGE_MS = 15_000;

// D45, D48 and D51 keep admission closed at qualification, before any storage inspection.
const WINDOWS_ADMISSION_OPEN = false;
const monotonicNow = performance.now.bind(performance);
const registeredQualifications = new WeakSet();
const claimedQualifications = new WeakSet();

export async function qualifyOccupancyStorage(directory, { platform = process.platform, probes, now = monotonicNow } = {}) {
  if (platform === 'win32' && !WINDOWS_ADMISSION_OPEN) {
    return { ok: false, reason: 'storage-unverified', evidence: { admission: 'windows-closed' } };
  }
  const startedAt = now();
  const { result, chain } = await inspectOccupancyStorageWithChain(directory, { platform, probes });
  if (!result.ok || !chain?.length) {
    return { ok: false, reason: result.reason, evidence: result.evidence };
  }

  const qualification = issueOccupancyQualification({
    root: result.evidence.path,
    platform,
    chain,
    startedAt,
  });
  return { ok: true, qualification };
}

export function issueOccupancyQualification({ root, platform, chain, startedAt, files }) {
  if (!Array.isArray(chain) || chain.length === 0) {
    throw new TypeError('Expected a non-empty occupancy chain');
  }

  let allowedFiles;
  if (files !== undefined) {
    if (!Array.isArray(files)) throw new TypeError('Expected a list of occupancy store filenames');
    allowedFiles = [...files];
    if (allowedFiles.length === 0 || !allowedFiles.every((file) =>
      typeof file === 'string' && file && file !== '.' && file !== '..' && !/[\\/:\0]/.test(file))) {
      throw new TypeError('Expected a non-empty list of occupancy store filenames');
    }
    Object.freeze(allowedFiles);
  }

  for (const entry of chain) Object.freeze(entry);
  const qualification = Object.freeze({
    root, platform, chain: Object.freeze(chain), startedAt,
    ...(allowedFiles === undefined ? {} : { files: allowedFiles }),
  });
  registeredQualifications.add(qualification);
  return qualification;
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
