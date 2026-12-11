/** Creates the OS-profile occupancy writer (OW-098 D39) for its only production importer, occupancy-mutation.mjs. */
import { resolveOccupancyRoot } from './brand-home.mjs';
import { createOccupancyRootWriter } from './home-write.mjs';

// OW-098 D39 binds occupancy writes to the OS-profile root even when the brand home moves.
export function createOccupancyWriter({ root = resolveOccupancyRoot() } = {}) {
  return createOccupancyRootWriter(root);
}
