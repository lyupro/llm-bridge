/** Publishes a run report and attests to the bytes verified at its named destination. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeRunBytesAtomic } from '../atomic-json.mjs';
import { renderAdvisorReport } from '../runner/advisor-report.mjs';
import { renderReviewReport } from '../runner/review-report.mjs';
import { safeSlice } from './paths.mjs';

export const REPORT_FILE = 'report.md';

export function isReportSha256(value) {
  return typeof value === 'string' && value.length === 64 && !/[^0-9a-f]/.test(value);
}

export function sha256Of(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function matchesReportSha256(bytes, expected) {
  return sha256Of(bytes) === expected;
}

function failure(stage, error) {
  const reason = String(error?.message ?? error).replace(/[\r\n\u2028\u2029]+/g, ' ');
  return { ok: false, stage, reason: boundedReportReason(reason) };
}

export function boundedReportReason(reason) {
  return reason.length <= 200 ? reason : `${safeSlice(reason, 197)}...`;
}

export function publishReport({ runDir, name, render }) {
  let file;
  let bytes;
  try {
    file = path.join(runDir, name);
    bytes = Buffer.from(render(), 'utf8');
  } catch (error) {
    return failure('render', error);
  }

  try {
    writeRunBytesAtomic(file, bytes);
  } catch (error) {
    return failure('write', error);
  }

  // OW-097 D4 and OW-142 D2 bind the hash to the bytes read at the published path.
  try {
    const readBack = fs.readFileSync(file);
    if (bytes.equals(readBack)) {
      return { ok: true, name, sha256: sha256Of(readBack) };
    }
  } catch (error) {
    return failure('verification', error);
  }
  return failure('verification', 'bytes differ');
}

export function hasReadOnlyReport(agent, phase) {
  return agent === 'codex-scout' || agent === 'codex-review' || (agent === 'codex-advisor' && phase === 'advise');
}

export function renderReadOnlyReport({ run, agent, result, allowMissingAlreadyDecided }) {
  if (agent === 'codex-advisor') return renderAdvisorReport({ run, result, allowMissingAlreadyDecided });
  if (agent === 'codex-review') return renderReviewReport({ run, result });
  if (agent !== 'codex-scout') throw new TypeError(`Unknown report role: ${agent}`);
  // OW-142 D2 preserves the scout's original extraction bytes, including existing line breaks.
  if (typeof result?.report_markdown !== 'string' || result.report_markdown.length === 0) {
    throw new TypeError('report_markdown is empty or missing');
  }
  return `${result.report_markdown}\n`;
}

export function publishReadOnlyReport({ runDir, agent, result }) {
  return publishReport({
    runDir,
    name: REPORT_FILE,
    render: () => renderReadOnlyReport({ run: path.basename(runDir), agent, result }),
  });
}
