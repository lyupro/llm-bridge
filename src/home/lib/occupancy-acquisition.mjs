/** Acquires storage qualifications for the current OS account under OW-098 D51. */
import { resolveOccupancyRoot } from './brand-home.mjs';
import { acquireOccupancyStorageCore } from './occupancy-acquisition-core.mjs';
import { repairOccupancyAccount } from './occupancy-repair.mjs';

const WINDOWS_ADMISSION_OPEN = false;

export function acquireOccupancyStorage() {
  return acquireOccupancyStorageCore({
    platform: process.platform,
    root: resolveOccupancyRoot(),
    windowsAdmissionOpen: WINDOWS_ADMISSION_OPEN,
  });
}

export function repairAccountOccupancy({ maintenance }) {
  return repairOccupancyAccount({
    maintenance,
    platform: process.platform,
    root: resolveOccupancyRoot(),
    windowsAdmissionOpen: WINDOWS_ADMISSION_OPEN,
  });
}
