/** Records synchronous Git-read retirement so D35 can revoke a crashing worker while its process is still alive. */
import fs from 'node:fs';
import path from 'node:path';
import { writeHomeJsonAtomic } from '../atomic-json.mjs';
import { stateDirWriter } from '../home-write.mjs';
import { GIT_READ_BINDINGS_ARTIFACT, bindingInstant, gitReadRegistryDir, launchIdHash } from './git-binding.mjs';

function markerPath(stateDir, launchId) {
  return path.join(gitReadRegistryDir(stateDir), `retire-${launchIdHash(launchId)}.json`);
}

function markerExists(file) {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export function markLaunchRetiring({ stateDir, launchId, now }) {
  const file = markerPath(stateDir, launchId);
  if (markerExists(file)) return;
  const markedAt = new Date(bindingInstant(now)).toISOString();
  writeHomeJsonAtomic(stateDirWriter(stateDir), GIT_READ_BINDINGS_ARTIFACT, file, { launchId, markedAt });
}

export function launchRetirementMarked({ stateDir, launchId }) {
  const file = markerPath(stateDir, launchId);
  try {
    // D35 treats the marker's presence as terminal regardless of its contents.
    return markerExists(file);
  } catch {
    return true;
  }
}
