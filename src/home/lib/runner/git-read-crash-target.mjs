/** Tracks armed Git-read launches so D35 can revoke them while a crashing worker is still alive. */
import { markLaunchRetiring } from './git-read-retire-marker.mjs';

const armedLaunches = new Map();

export function armGitReadLaunch({ stateDir, launchId }) {
  armedLaunches.set(launchId, stateDir);
}

export function disarmGitReadLaunch(launchId) {
  armedLaunches.delete(launchId);
}

export function markArmedGitReadLaunches(now) {
  const failures = [];
  for (const [launchId, stateDir] of armedLaunches) {
    try {
      markLaunchRetiring({ stateDir, launchId, now });
    } catch (error) {
      let message;
      try {
        message = String(error instanceof Error ? error.message : error);
      } catch {
        message = 'Unable to describe marker error';
      }
      failures.push({ launchId, message });
    }
  }
  return failures;
}
