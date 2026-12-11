/** Initializes an empty account occupancy store under proven maintenance exclusion (OW-098 D43/D46). */
import fs from 'node:fs/promises';
import { resolveOccupancyRoot } from './brand-home.mjs';
import { occupancyChainSnapshot, sameOccupancyChain } from './occupancy-chain.mjs';
import { buildOccupancyMarker, OCCUPANCY_MARKER_FILE } from './occupancy-format.mjs';
import { applyOccupancyMutation } from './occupancy-mutation.mjs';
import { checkOccupancyQualificationAge, qualifyOccupancyStorage } from './occupancy-qualification.mjs';
import { withOccupancySetLock } from './occupancy-set-lock.mjs';
import { readOccupancyStore } from './occupancy-store.mjs';
import { createOccupancyWriter } from './occupancy-writer.mjs';

const isConsistentEmpty = (store) => store.status === 'consistent' && store.records.size === 0;

export async function repairOccupancyAccount({
  maintenance, root = resolveOccupancyRoot(), platform = process.platform, probes, now,
  withSetLock = withOccupancySetLock, writer, lstat = fs.lstat,
} = {}) {
  if (typeof maintenance !== 'function') throw new TypeError('maintenance must be a function');
  let proof = await maintenance();
  if (proof?.ok !== true) return { ok: false, reason: 'occupancy-maintenance-unproven', detail: proof };

  const initial = await qualifyOccupancyStorage(root, { platform, probes, now });
  if (!initial.ok) return initial;
  root = initial.qualification.root;

  const lock = await withSetLock(async () => {
    const store = await readOccupancyStore({ root });
    if (store.status === 'consistent') return { ok: true, action: 'none' };
    if (store.status === 'inconsistent') return { ok: false, reason: 'needs-repair', problems: store.problems };
    if (store.status === 'empty') return { ok: true, action: 'initialized' };

    const snapshot = await occupancyChainSnapshot(root, { platform, lstat });
    if (!snapshot.ok || snapshot.chain[0].path === root ||
        !sameOccupancyChain(snapshot.chain, initial.qualification.chain, { platform })) {
      return { ok: false, reason: 'storage-identity-changed', detail: 'chain-before-creation' };
    }
    const age = checkOccupancyQualificationAge(initial.qualification, { now });
    if (!age.ok) return age;

    if (writer === undefined) writer = createOccupancyWriter({ root });
    try {
      writer.mkdirSync('occupancy', root);
    } catch {
      return { ok: false, reason: 'storage-identity-changed', detail: 'directory-creation' };
    }
    return { ok: true, action: 'created' };
  }, { root, platform });
  if (!lock.held) return lock;
  if (!lock.value.ok || lock.value.action === 'none') return lock.value;

  const fresh = await qualifyOccupancyStorage(root, { platform, probes, now });
  if (!fresh.ok) return fresh;
  if (fresh.qualification.chain[0].path !== root) {
    return { ok: false, reason: 'storage-identity-changed', detail: 'directory-before-publication' };
  }
  proof = await maintenance();
  if (proof?.ok !== true) return { ok: false, reason: 'occupancy-maintenance-unproven', detail: proof };

  const result = await applyOccupancyMutation(fresh.qualification, (store) => {
    if (store.status === 'empty') {
      return {
        ok: true,
        publications: [{ file: OCCUPANCY_MARKER_FILE, record: buildOccupancyMarker({ treeKeys: [] }) }],
      };
    }
    if (isConsistentEmpty(store)) return { ok: true, publications: [] };
    if (store.status === 'inconsistent') return { ok: false, reason: 'needs-repair', problems: store.problems };
    return { ok: false, reason: 'storage-identity-changed', detail: 'store-before-publication' };
  }, { root, platform, lstat, now, withSetLock, writer, verify: isConsistentEmpty });
  if (!result.ok) return result;
  return { ok: true, action: result.published.length ? lock.value.action : 'none' };
}
