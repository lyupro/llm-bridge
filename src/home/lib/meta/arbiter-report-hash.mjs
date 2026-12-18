/** Checks that an OK arbiter verdict still matches its report bytes. */
import fs from 'node:fs';
import path from 'node:path';
import { RECORDED_STATUS } from '../runner/recorded-statuses.mjs';
import { isReportSha256, matchesReportSha256, REPORT_FILE } from './report-publication.mjs';

// OW-097 D4 binds re-delivery to the bytes verified at publication.
export function arbiterReportMismatch({ runDir, meta, reportBytes } = {}) {
  if (meta?.agent !== 'codex-arbiter' || meta.status !== RECORDED_STATUS.OK) return null;
  const expected = meta.report_sha256;
  if (!isReportSha256(expected)) {
    return 'meta.json has no report_sha256';
  }

  try {
    const bytes = reportBytes ?? fs.readFileSync(path.join(runDir, REPORT_FILE));
    return matchesReportSha256(bytes, expected)
      ? null : 'report.md no longer matches meta.json#report_sha256';
  } catch {
    return 'report.md is missing or unreadable';
  }
}
