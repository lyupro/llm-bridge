/** Owns the worker's in-memory Git-read key and its launch lifetime (Plan_85 D32/D33). */
import fs from 'node:fs';
import path from 'node:path';
import { CLI_NAMES } from '../cli-names.mjs';
import { activateBinding, decodeBindingRecord, newBindingToken, retireLaunch } from './git-binding.mjs';
import { currentWorkerGeneration } from './git-binding-worker.mjs';
import { armGitReadLaunch, disarmGitReadLaunch } from './git-read-crash-target.mjs';
import { readGitReadDelivery } from './git-read-delivery.mjs';
import { GIT_READ_RECORD_FILE } from './git-read-publish.mjs';
import { createGitReadWitness } from './git-read-witness.mjs';

// D33: switch on only after passes 7–8.
export const GIT_READ_KEY_DELIVERY = false;

export async function startGitRead({ runDir, order, stateDir, now, worker }) {
  const { git_read: binding } = order;
  if (binding == null) return { token: null, deliver: false, note: undefined, witness: null, finish: async () => {} };

  const { record_file: file, digest, launch_id: launchId, expires_at: expiresAt } = binding;
  const recordFile = path.resolve(runDir, file);
  // D32 binds this pass to its own published file, including when a path names a symlink.
  if (path.relative(runDir, recordFile) !== GIT_READ_RECORD_FILE || !fs.lstatSync(recordFile).isFile()) {
    throw new Error(`record_file must identify a regular ${GIT_READ_RECORD_FILE} directly inside runDir`);
  }
  const record = decodeBindingRecord(fs.readFileSync(recordFile), digest);
  if (typeof record === 'string') throw new Error(record);
  if (record.launchId !== launchId) throw new Error('launch id mismatch');
  const { deliver, note } = readGitReadDelivery(order, record);

  // D35 also covers activation that crashes after writing only part of the registry.
  armGitReadLaunch({ stateDir, launchId });
  let token;
  try {
    token = newBindingToken();
    const result = await activateBinding({
      stateDir, token, runDir, recordFile, digest, launchId, expiresAt,
      worker: worker === undefined ? currentWorkerGeneration() : worker,
    });
    if (!result.ok) throw new Error(result.reason);
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }

  return {
    token,
    deliver,
    note,
    witness: order.agent === 'codex-review' ? createGitReadWitness({
      token, launchId, digest, protocolVersion: record.protocolVersion, grant: record.grant, cliName: CLI_NAMES[0],
    }) : null,
    finish: async () => {
      const result = await retireLaunch({ stateDir, launchId, now: now() });
      disarmGitReadLaunch(launchId);
      return result;
    },
  };
}
