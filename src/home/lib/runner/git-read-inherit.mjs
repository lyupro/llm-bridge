/** Reads a finished parent's verified git-read grant so its resumed child keeps the same grant (Plan_85 D32). */
import fs from 'node:fs';
import path from 'node:path';
import { readJsonFileSync } from '../json-file.mjs';
import { decodeBindingRecord } from './git-binding.mjs';
import { GIT_READ_RECORD_FILE } from './git-read-publish.mjs';

// D32 reuses the finished parent's frozen grant independently of its expiry or liveness.
export function inheritGitReadGrant(parentDir) {
  try {
    const { git_read: binding } = readJsonFileSync(path.join(parentDir, 'worker.json'));
    if (binding === undefined || binding === null) return { grant: null, parentLaunchId: null, homeId: null };

    const recordFile = path.resolve(parentDir, GIT_READ_RECORD_FILE);
    if (typeof binding.record_file !== 'string' || path.resolve(binding.record_file) !== recordFile) {
      throw new Error('foreign record path');
    }
    const stat = fs.lstatSync(recordFile);
    if (stat.isSymbolicLink()) throw new Error('foreign record path: binding is a symbolic link');
    if (!stat.isFile()) throw new Error('corrupt-binding: binding is not a regular file');

    const record = decodeBindingRecord(fs.readFileSync(recordFile), binding.digest);
    if (typeof record === 'string') throw new Error(record);
    if (record.launchId !== binding.launch_id) throw new Error('launch id mismatch');
    return { grant: record.grant, parentLaunchId: record.launchId, homeId: record.homeId };
  } catch (error) {
    const reason = error.code === 'ENOENT' ? `missing file: ${error.path}` : error.message;
    throw new Error(`Cannot inherit git-read grant from ${parentDir}: ${reason}`, { cause: error });
  }
}
