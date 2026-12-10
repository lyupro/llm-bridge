/** Owns the transport list and age decision shared by automatic and manual cleanup. */
import fs from 'node:fs';
import path from 'node:path';
import { liveRuns, normalizePath } from '../hooks/live-runs.mjs';
import { settlementCleanupProtection } from './meta/settlement-protection.mjs';
import { isMarkedRunDirName, RUN_FOLDER_MARKER } from './runner/run-id.mjs';

export { settlementCleanupProtection };

// Plan_17 step 3 found one order's copied list and age default diverging on the same day. Keeping
// the transport boundary here prevents automatic cleanup from eating accounting files.
export const TRANSPORT_FILES = Object.freeze([
  'events.jsonl',
  'stdout-arrivals.jsonl',
  // Keep the old name for run folders written before OW-098 D7.
  'stdout-receipts.jsonl',
  'stderr.log',
  'raw.log',
]);

const DAY_MS = 24 * 60 * 60 * 1000;

function wallTimeAsUtc(timestamp) {
  const local = new Date(timestamp);
  const utc = new Date(0);
  utc.setUTCFullYear(local.getFullYear(), local.getMonth(), local.getDate());
  utc.setUTCHours(local.getHours(), local.getMinutes(), local.getSeconds());
  return utc.getTime();
}

function firstLocalInstant(iso) {
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return null;
  // Date.parse picks the first repeated instant and can normalize a gap or an invalid date.
  return new Date(wallTimeAsUtc(timestamp)).toISOString() === `${iso}Z` ? timestamp : null;
}

// Plan_88 D1 uses host-local time because the runner writes local digits in run-dir.mjs.
function ageDate(runName) {
  // OW-098 D18 marked folders must age like their unmarked twins in both retention and prune.
  const name = isMarkedRunDirName(runName) ? runName.replace(RUN_FOLDER_MARKER, '_') : runName;
  const match = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})(\d{2})(?:_|$)/.exec(name);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const first = firstLocalInstant(`${year}-${month}-${day}T${hour}:${minute}:${second}.000`);
  if (first === null) return null;

  // Try the offsets around this wall time so a repeated run time cannot trigger early cleanup.
  const wallTime = wallTimeAsUtc(first);
  let latest = first;
  for (const probe of [wallTime - DAY_MS, wallTime, wallTime + DAY_MS]) {
    const candidate = wallTime + (probe - wallTimeAsUtc(probe));
    if (candidate > latest && wallTimeAsUtc(candidate) === wallTime) latest = candidate;
  }
  return latest;
}

function nowTimestamp(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(value ?? '');
  return Number.isNaN(parsed) ? Date.now() : parsed;
}

function ageCutoff(olderThan, now) {
  if (!olderThan) return null;
  if (olderThan.kind === 'duration') {
    const unit = olderThan.unit === 'h' ? 60 * 60 * 1000 : DAY_MS;
    return now - olderThan.amount * unit;
  }
  return firstLocalInstant(`${olderThan.date}T00:00:00.000`);
}

/** Returns whether a run is older than a parsed threshold, using only its folder name. */
export function runIsOlderThan(runName, olderThan, now = Date.now()) {
  const timestamp = ageDate(runName);
  if (timestamp === null || !olderThan) return false;
  const cutoff = ageCutoff(olderThan, nowTimestamp(now));
  return cutoff !== null && timestamp < cutoff;
}

/**
 * Removes only regular transport files from old, non-live runs.
 *
 * Plan_17 step 4 makes cleanup deliberately best effort: a full disk must not stop a new run, and
 * deleting one named file cannot justify recursive removal of a run folder or accounting artifacts.
 */
export function cleanupRetention(runsDir, config, options = {}) {
  // Do not inspect days when disabled. A stale or malformed day value must not re-enable cleanup.
  if (!config?.enabled) return null;
  const days = config.days;
  if (typeof days !== 'number' || !Number.isFinite(days) || days <= 0) return null;

  const filesystem = options.fs || fs;
  const protection = options.protection ?? settlementCleanupProtection;
  const now = options.now ?? Date.now();
  let entries;
  try {
    entries = filesystem.readdirSync(runsDir, { withFileTypes: true });
  } catch {
    return null;
  }

  let live = new Set();
  try {
    // Normalized like every other path comparison in the package: a case difference between the
    // scan and the probe would make a live run look like a stale one, and this deletes files.
    live = new Set(liveRuns(runsDir).map(({ dir }) => normalizePath(dir)));
  } catch {
    // The launcher wraps the whole pass too; when the shared probe cannot answer, retain every
    // run rather than repeating the abandoned-run incident with a live folder as a target.
    return null;
  }

  const removedRuns = new Set();
  let bytesFreed = 0;
  for (const entry of entries) {
    let isDirectory;
    try {
      isDirectory = entry.isDirectory();
    } catch {
      continue;
    }
    if (!isDirectory) continue;

    const runDir = path.join(runsDir, entry.name);
    if (live.has(normalizePath(runDir)) || !runIsOlderThan(entry.name, {
      kind: 'duration',
      amount: days,
      unit: 'd',
    }, now)) continue;

    // OW-098 7.4i preserves all transport evidence until the attempt clears settlement protection.
    if (protection(runDir).protected) continue;

    for (const filename of TRANSPORT_FILES) {
      const target = path.join(runDir, filename);
      let stat;
      try {
        stat = filesystem.lstatSync(target);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      try {
        filesystem.unlinkSync(target);
      } catch {
        continue;
      }
      removedRuns.add(entry.name);
      if (Number.isFinite(stat.size) && stat.size > 0) bytesFreed += stat.size;
    }
  }

  return removedRuns.size ? { bytes_freed: bytesFreed, runs: removedRuns.size, days } : null;
}
