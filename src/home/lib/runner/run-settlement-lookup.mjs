/** Finds the stored settlement for a recorded attempt in the installed home (OW-098 D34 and D4). */
import fs from 'node:fs';
import path from 'node:path';
import { readRunAttemptId, RUN_ID_SOURCE } from '../meta/run-attempt-id.mjs';
import { readPublishedSettlement } from './published-settlement.mjs';

export const RUN_SETTLEMENT_LOOKUP_PROTOCOL = 1;

export function findRunSettlement(projectDir, runId) {
  if (typeof runId !== 'string' || !runId.trim()) throw new TypeError('runId must be a non-blank string');

  let entries;
  try {
    entries = fs.readdirSync(projectDir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return Object.freeze({ outcome: 'not_found', reason: error.code });
  }

  const names = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const matches = [];
  for (const name of names) {
    const dir = path.join(projectDir, name);
    try {
      const { source, runId: recordedId } = readRunAttemptId({ runDir: dir });
      if (source === RUN_ID_SOURCE.RECORDED && recordedId === runId) matches.push(dir);
    } catch {
      // D34 requires a readable recorded ID before a folder can hold a valid settlement.
    }
  }

  if (matches.length === 0) return Object.freeze({ outcome: 'not_found' });
  if (matches.length > 1) return Object.freeze({ outcome: 'ambiguous', dirs: Object.freeze(matches) });

  const [dir] = matches;
  const settlement = readPublishedSettlement(dir);
  if (settlement.kind === 'absent') return Object.freeze({ outcome: 'not_sealed', dir });
  if (settlement.kind === 'invalid') {
    return Object.freeze({ outcome: 'invalid', dir, message: settlement.reason });
  }
  return Object.freeze({ outcome: 'found', dir, bytes: settlement.bytes });
}
