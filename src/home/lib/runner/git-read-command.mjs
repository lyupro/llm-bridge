/** Plan_85 D29 and D31 route read-only Git evidence through the installed home and its launch binding. */
import { brandStateDir } from '../brand-home.mjs';
import { directoryDigest } from '../kernel-lock.mjs';
import { gitRead } from './git-read.mjs';

export const GIT_READ_COMMAND_PROTOCOL = 1;

function requireHomeId(homeRoot) {
  const homeId = directoryDigest(homeRoot);
  if (homeId === null) throw new Error('The Git-read command home no longer exists.');
  return homeId;
}

export function gitReadHandshake({ homeRoot }) {
  return { homeRoot, homeId: requireHomeId(homeRoot), homeProtocol: GIT_READ_COMMAND_PROTOCOL };
}

export function runGitReadCommand({ homeRoot, token, operation, operands, cwd, now, gitReadImpl = gitRead }) {
  const stateDir = brandStateDir(homeRoot);
  const expectedHomeId = requireHomeId(homeRoot);

  return gitReadImpl({ stateDir, token, expectedHomeId, now, cwd, operation, operands });
}
