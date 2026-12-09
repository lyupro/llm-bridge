/** Plan_85 D29 and D31 route read-only Git evidence through the installed home and its launch binding. */
import { brandStateDir } from '../brand-home.mjs';
import { directoryDigest } from '../kernel-lock.mjs';
import { gitRead } from './git-read.mjs';

export const GIT_READ_COMMAND_PROTOCOL = 1;

export function runGitReadCommand({ homeRoot, token, operation, operands, cwd, now, gitReadImpl = gitRead }) {
  const stateDir = brandStateDir(homeRoot);
  const expectedHomeId = directoryDigest(homeRoot);
  if (expectedHomeId === null) throw new Error('The Git-read command home no longer exists.');

  return gitReadImpl({ stateDir, token, expectedHomeId, now, cwd, operation, operands });
}
