/** Adds the OW-143 essence command to fresh replies backed by a readable recorded answer. */
import fs from 'node:fs';
import path from 'node:path';
import { AGENTS } from '../agents.mjs';
import { parseJsonBytes } from '../json-file.mjs';
import { RECORDED_STATUS } from '../runner/recorded-statuses.mjs';
import { readCommand } from './read-command.mjs';
import { sha256Of } from './report-publication.mjs';

export const essenceReferencePrefix = (runDir) => `Essence: llm-bridge report essence ${runDir} · `;

function hasReadableAnswer(runDir, meta) {
  const file = path.join(runDir, AGENTS[meta.agent].result);
  try {
    if (!fs.lstatSync(file).isFile()) return false;
    const bytes = fs.readFileSync(file);
    // The report can fail independently of the answer. Check the bytes essence will open.
    if (Object.hasOwn(meta, 'answer_sha256') && sha256Of(bytes) !== meta.answer_sha256) return false;
    const answer = parseJsonBytes(file, bytes);
    return answer !== null && typeof answer === 'object' && !Array.isArray(answer);
  } catch {
    return false;
  }
}

export function withEssenceReference(rows, runDir, meta) {
  if ((meta.status !== RECORDED_STATUS.OK && meta.status !== RECORDED_STATUS.FAIL) ||
      meta.result_ok !== true || !meta.finished_at || !Object.hasOwn(AGENTS, meta.agent)) return rows;
  // An accepted stop can leave a filled answer before the runner freezes the stopped reply.
  if (meta.stop?.trigger === 'operator-request' || meta.stop?.trigger === 'deadline') return rows;
  if (meta.agent === 'codex-advisor' && !['scope', 'advise'].includes(meta.phase)) return rows;
  if (!path.isAbsolute(runDir) || (process.platform === 'win32' && path.parse(runDir).root.length === 1)) return rows;

  const log = `Log: ${readCommand(runDir)}`;
  const index = rows.findLastIndex((row) => row === log || row.endsWith(` · ${log}`));
  const prefix = essenceReferencePrefix(runDir);
  if (index === -1 || rows[index].startsWith(prefix) || !hasReadableAnswer(runDir, meta)) return rows;
  return [...rows.slice(0, index), prefix + rows[index], ...rows.slice(index + 1)];
}
