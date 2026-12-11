/** Creates the registered writer for the working-tree occupancy store, bound to its OS-profile root (OW-098 D39). */
import { resolveOccupancyRoot } from './brand-home.mjs';
import { createOccupancyRootWriter } from './home-write.mjs';

// OW-098 D39 binds occupancy writes to the OS-profile root even when the brand home moves.
export function createOccupancyWriter({ root = resolveOccupancyRoot() } = {}) {
  return createOccupancyRootWriter(root);
}
