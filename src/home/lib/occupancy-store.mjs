/** Reads the occupancy set and decides whether a tree can be admitted under OW-098 D41/D43. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { classifyHomePath } from './home-registry.mjs';
import { readJsonFile } from './json-file.mjs';
import {
  OCCUPANCY_EVIDENCE_FILE,
  OCCUPANCY_MARKER_FILE,
  occupancySetDigest,
  validateOccupancyMarker,
  validateOccupancyRecord,
} from './occupancy-format.mjs';

async function readEntry(root, entry, validate) {
  const file = path.join(root, entry);
  try {
    if (!(await fs.lstat(file)).isFile()) return { ok: false, reason: 'unreadable' };
    return validate(await readJsonFile(file));
  } catch (error) {
    return { ok: false, reason: error.cause instanceof SyntaxError ? 'not-object' : 'unreadable' };
  }
}

export async function readOccupancyStore({ root }) {
  const store = { status: 'inconsistent', marker: null, records: new Map(), problems: [] };
  let entries;
  try {
    entries = await fs.readdir(root);
  } catch (error) {
    if (error.code === 'ENOENT') {
      store.status = 'absent';
    } else {
      store.problems.push({
        entry: root,
        reason: error.code === 'ENOTDIR' ? 'not-directory' : 'unreadable',
      });
    }
    return store;
  }

  const treeKeys = [];
  let markerPresent = false;
  let ignoredCount = 0;
  for (const entry of entries) {
    const artifact = classifyHomePath(entry, { rootKind: 'occupancy' });
    if (artifact?.role === 'atomic-temporary' || entry === OCCUPANCY_EVIDENCE_FILE) {
      ignoredCount += 1;
    } else if (artifact?.role !== 'primary') {
      store.problems.push({ entry, reason: 'unknown-entry' });
    } else if (entry === OCCUPANCY_MARKER_FILE) {
      markerPresent = true;
      const result = await readEntry(root, entry, validateOccupancyMarker);
      if (result.ok) store.marker = result.marker;
      else store.problems.push({ entry, reason: result.reason });
    } else {
      const treeKey = path.posix.parse(entry).name;
      treeKeys.push(treeKey);
      const result = await readEntry(root, entry, (value) => validateOccupancyRecord(value, { treeKey }));
      if (result.ok) store.records.set(treeKey, result.record);
      else store.problems.push({ entry, reason: result.reason });
    }
  }

  // D41 checks the set of filenames even when a record's contents fail validation.
  if (!markerPresent && treeKeys.length > 0) {
    store.problems.push({ entry: OCCUPANCY_MARKER_FILE, reason: 'marker-missing' });
  } else if (store.marker && (
    store.marker.count !== treeKeys.length || store.marker.digest !== occupancySetDigest(treeKeys)
  )) {
    store.problems.push({ entry: OCCUPANCY_MARKER_FILE, reason: 'set-mismatch' });
  }

  if (store.problems.length === 0) {
    store.status = entries.length === ignoredCount ? 'empty' : 'consistent';
  }
  return store;
}

export function decideTreeAdmission(store, treeKey) {
  switch (store.status) {
    case 'consistent':
      return store.records.has(treeKey)
        ? { verdict: 'enrolled', record: store.records.get(treeKey) }
        : { verdict: 'new-tree' };
    case 'absent':
    case 'empty':
      return { verdict: 'needs-account-repair' };
    case 'inconsistent':
      return { verdict: 'needs-repair', problems: store.problems };
    default:
      throw new TypeError('Unknown occupancy store status');
  }
}
