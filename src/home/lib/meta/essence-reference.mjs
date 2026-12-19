/** Adds the OW-143 essence command to replies backed by a readable recorded answer. */
import path from 'node:path';
import { AGENTS } from '../agents.mjs';
import { RECORDED_STATUS } from '../runner/recorded-statuses.mjs';
import { readCommand } from './read-command.mjs';

export const essenceReferencePrefix = (runDir) => `Essence: llm-bridge report essence ${runDir} · `;

export function withEssenceReference(rows, runDir, meta, answer) {
  if ((meta.status !== RECORDED_STATUS.OK && meta.status !== RECORDED_STATUS.FAIL) ||
      meta.result_ok !== true || !meta.finished_at || !Object.hasOwn(AGENTS, meta.agent)) return rows;
  // A stop can leave a filled answer on a failed run. An OK verdict still earns the reference.
  if (meta.status !== RECORDED_STATUS.OK &&
      (meta.stop?.trigger === 'operator-request' || meta.stop?.trigger === 'deadline')) return rows;
  if (meta.agent === 'codex-advisor' && !['scope', 'advise'].includes(meta.phase)) return rows;
  if (!path.isAbsolute(runDir) || (process.platform === 'win32' && path.parse(runDir).root.length === 1)) return rows;
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return rows;

  const log = `Log: ${readCommand(runDir)}`;
  const index = rows.findLastIndex((row) => row === log || row.endsWith(` · ${log}`));
  const prefix = essenceReferencePrefix(runDir);
  if (index === -1 || rows[index].startsWith(prefix)) return rows;
  return [...rows.slice(0, index), prefix + rows[index], ...rows.slice(index + 1)];
}
