/** Retires a run's git-read launch for stop and the sweep, which run when the worker could not (Plan_85 D32/D33). */
import path from 'node:path';
import { readJsonFile } from '../json-file.mjs';
import { retireLaunch } from './git-binding.mjs';

// Never throws: a failed retirement must not block stop or the sweep; the launch still expires.
export async function retireRunGitRead(runDir, options) {
  try {
    const order = await readJsonFile(path.join(runDir, 'worker.json')).catch(() => null);
    if (order?.git_read == null) return { retired: false };

    const { stateDir, now } = options;
    await retireLaunch({ stateDir, launchId: order.git_read.launch_id, now: now() });
    return { retired: true };
  } catch (error) {
    return { retired: false, error: error instanceof Error ? error.message : String(error) };
  }
}
