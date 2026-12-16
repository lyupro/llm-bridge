/** Enrolls trees and updates existing occupancy records under the set lock (OW-098 D41/D46). */
import { isDeepStrictEqual } from 'node:util';
import {
  buildOccupancyMarker,
  OCCUPANCY_FORMAT_VERSION,
  OCCUPANCY_MARKER_FILE,
  OCCUPANCY_RECORD_FORMAT,
  occupancyRecordFile,
  validateOccupancyRecord,
} from './occupancy-format.mjs';
import { applyOccupancyMutation } from './occupancy-mutation.mjs';
import { decideTreeAdmission } from './occupancy-store.mjs';

export async function enrollOccupancyTree(qualification, treeKey, {
  since = new Date().toISOString(), ...mutationOptions
} = {}) {
  const result = await applyOccupancyMutation(qualification, (store) => {
    const { verdict, ...details } = decideTreeAdmission(store, treeKey);
    if (verdict === 'enrolled') return { ok: true, publications: [] };
    if (verdict !== 'new-tree') return { ok: false, reason: verdict, ...details };

    const record = {
      format: OCCUPANCY_RECORD_FORMAT, version: OCCUPANCY_FORMAT_VERSION, treeKey, state: 'idle', since,
    };
    const validation = validateOccupancyRecord(record, { treeKey });
    if (!validation.ok) throw new TypeError(`Invalid occupancy record: ${validation.reason}`);

    return {
      ok: true,
      publications: [
        { file: OCCUPANCY_MARKER_FILE, record: buildOccupancyMarker({ treeKeys: [...store.records.keys(), treeKey] }) },
        { file: occupancyRecordFile(treeKey), record },
      ],
    };
  }, {
    ...mutationOptions,
    // The store only includes records that passed schema validation.
    verify: (store) => store.status === 'consistent' && store.records.get(treeKey)?.state === 'idle',
  });

  if (result.ok && result.published.length === 0) return { ...result, verdict: 'enrolled' };
  return result;
}

export async function updateOccupancyRecord(qualification, treeKey, record, mutationOptions) {
  const validation = validateOccupancyRecord(record, { treeKey });
  if (!validation.ok) throw new TypeError(`Invalid occupancy record: ${validation.reason}`);

  return applyOccupancyMutation(qualification, (store) => {
    const { verdict, ...details } = decideTreeAdmission(store, treeKey);
    if (verdict === 'new-tree') return { ok: false, reason: 'occupancy-record-missing' };
    if (verdict !== 'enrolled') return { ok: false, reason: verdict, ...details };

    return { ok: true, publications: [{ file: occupancyRecordFile(treeKey), record }] };
  }, {
    ...mutationOptions,
    verify: (store) => store.status === 'consistent' && isDeepStrictEqual(store.records.get(treeKey), record),
  });
}
