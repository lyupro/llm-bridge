/** Uses the verdict's report evidence on both fresh and cached reply paths. */
import fs from 'node:fs';
import path from 'node:path';
import { AGENTS } from '../agents.mjs';
import { RECORDED_STATUS } from '../runner/recorded-statuses.mjs';
import { essenceReferencePrefix } from './essence-reference.mjs';
import { hasReadOnlyReport, isReportSha256, REPORT_FILE } from './report-publication.mjs';

export function reportUnavailableRow(meta) {
  const unavailable = meta?.status === RECORDED_STATUS.OK ? meta.report_unavailable : null;
  return unavailable
    ? `Report unavailable: the answer is complete. The report file could not be attested and cannot be exported (${unavailable.stage}: ${unavailable.reason}).`
    : null;
}

function isFile(file) {
  try {
    return fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true;
  } catch {
    return false;
  }
}

export function withReportEvidence(reply, runDir, agent, meta) {
  if (meta?.status !== RECORDED_STATUS.OK || !hasReadOnlyReport(agent, meta.phase) ||
      (!meta.report_sha256 && !meta.report_unavailable)) return reply;

  const rows = reply.split('\n');
  const reportPath = path.join(runDir, REPORT_FILE);
  const report = `Report: ${reportPath} · Log: `;
  const answer = `Report: ${path.join(runDir, AGENTS[agent].result)} · Log: `;
  // OW-142 D2 uses the verdict's read-back witness. A reply can check presence without re-hashing.
  const attested = !meta.report_unavailable && isReportSha256(meta.report_sha256) && isFile(reportPath);
  const before = attested ? answer : report;
  const after = attested ? report : answer;
  // Cached replies keep their original format while the report target follows current evidence.
  const prefix = essenceReferencePrefix(runDir);
  const index = rows.findIndex((row) => row.startsWith(before) || row.startsWith(prefix + before));
  if (index >= 0) {
    const keptPrefix = rows[index].startsWith(prefix) ? prefix : '';
    rows[index] = keptPrefix + after + rows[index].slice(keptPrefix.length + before.length);
  }

  const warning = reportUnavailableRow(meta);
  if (warning && !rows.includes(warning)) rows.push(warning);
  return rows.join('\n');
}
