/** Repairs the account store under proven maintenance exclusion (D43/D46/D51). Imported only by occupancy-acquisition.mjs and tests. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { acquireOccupancyStorageCore, checkOccupancyAdmission, qualifyOccupancyCreationSite } from './occupancy-acquisition-core.mjs';
import { isWindowsDrivePath, occupancyChainSnapshot, sameOccupancyChain } from './occupancy-chain.mjs';
import { buildOccupancyMarker, OCCUPANCY_MARKER_FILE } from './occupancy-format.mjs';
import { applyOccupancyMutation } from './occupancy-mutation.mjs';
import { checkOccupancyQualificationAge } from './occupancy-qualification.mjs';
import { withOccupancySetLock } from './occupancy-set-lock.mjs';
import { readOccupancyStore } from './occupancy-store.mjs';
import { createOccupancyWriter } from './occupancy-writer.mjs';

const isConsistentEmpty = (store) => store.status === 'consistent' && store.records.size === 0;

export async function repairOccupancyAccount({
  maintenance, root, platform, windowsAdmissionOpen, probes, now, userInfo, wallNow, bootTime,
  withSetLock = withOccupancySetLock, writer, lstat = fs.lstat,
} = {}) {
  if (typeof maintenance !== 'function') throw new TypeError('maintenance must be a function');
  let proof = await maintenance();
  if (proof?.ok !== true) return { ok: false, reason: 'occupancy-maintenance-unproven', detail: proof };

  const admission = checkOccupancyAdmission(platform, windowsAdmissionOpen);
  if (!admission.ok) return admission;
  if (typeof root !== 'string' || root.length === 0) throw new TypeError('Expected an explicit occupancy root');
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path.posix;
  const acquisition = {
    root, platform, windowsAdmissionOpen, probes, monotonicNow: now, userInfo, wallNow, bootTime,
    lstat: probes?.lstat ?? lstat,
  };
  if (windows ? !isWindowsDrivePath(root) : !paths.isAbsolute(root) || root.split('/').includes('..')) {
    return acquireOccupancyStorageCore(acquisition);
  }
  root = paths.resolve(root);

  // D51 checks the store before renewal can replace evidence of a changed directory.
  const store = await readOccupancyStore({ root });
  if (store.status === 'inconsistent') return { ok: false, reason: 'needs-repair', problems: store.problems };
  let action = store.status === 'consistent' ? 'none' : 'initialized';

  if (store.status === 'absent') {
    const site = await qualifyOccupancyCreationSite(acquisition);
    if (!site.ok) return site;
    const lock = await withSetLock(async () => {
      const current = await readOccupancyStore({ root });
      if (current.status === 'consistent') return { ok: true, action: 'none' };
      if (current.status === 'inconsistent') return { ok: false, reason: 'needs-repair', problems: current.problems };
      if (current.status === 'empty') return { ok: true, action: 'initialized' };

      const snapshot = await occupancyChainSnapshot(root, { platform, lstat });
      if (!snapshot.ok || snapshot.chain[0].path === root ||
          !sameOccupancyChain(snapshot.chain, site.qualification.chain, { platform })) {
        return { ok: false, reason: 'storage-identity-changed', detail: 'chain-before-creation' };
      }
      const age = checkOccupancyQualificationAge(site.qualification, { now });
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
    if (!lock.value.ok) return lock.value;
    action = lock.value.action;
  }

  // D51 orders renewal before the marker and outside the set lock used for creation.
  const fresh = await acquireOccupancyStorageCore({ ...acquisition, allowRebind: true });
  if (fresh.reason === 'needs-account-repair' || (fresh.ok && fresh.qualification.chain[0].path !== root)) {
    return { ok: false, reason: 'storage-identity-changed', detail: 'directory-before-publication' };
  }
  if (!fresh.ok) return fresh;
  const actionWithoutMarker = fresh.rebound ? 'rebound' : 'none';
  if (action === 'none') return { ok: true, action: actionWithoutMarker };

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
  return { ok: true, action: result.published.length ? action : actionWithoutMarker };
}
