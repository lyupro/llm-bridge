/** Publishes the arbiter report and returns its verified SHA-256 for collection. */
import path from 'node:path';
import { renderArbiterReport } from '../runner/arbiter-report.mjs';
import { bindArbiterProbes } from './arbiter-probe-binding.mjs';
import { readJson } from './paths.mjs';
import { boundedReportReason, publishReport, REPORT_FILE } from './report-publication.mjs';
import { streamCaptureFacts } from './stream-capture.mjs';

export function publishArbiterReport({ runDir, result }) {
  const publication = publishReport({
    runDir,
    name: REPORT_FILE,
    render() {
      const status = readJson(path.join(runDir, 'status.json'));
      const input = readJson(path.join(runDir, 'arbiter-input.json'));
      if (!input) throw new TypeError('arbiter-input.json is missing or unreadable');
      // OW-097 D4 binds the report to frozen inputs and the same capture rules as the verdict.
      const { events, captureComplete } = streamCaptureFacts({ runDir, status });
      const { receipts, problems } = bindArbiterProbes({ probes: result?.probes, events, captureComplete });
      if (problems.length) throw new Error(`could not bind probe receipts (${problems[0].key})`);
      return renderArbiterReport({
        run: path.basename(runDir), revision: status.source_revision, task: input.task,
        evidence: input.evidence, result, receipts,
      });
    },
  });
  if (publication.ok) return { ok: true, sha256: publication.sha256 };
  const { stage, reason } = publication;
  // OW-097 D4 used the same verdict reason for an unreadable target and a byte mismatch.
  const detail = stage === 'verification' ? 'bytes differ' : reason;
  return { ok: false, reason: boundedReportReason(`arbiter report ${stage} failed: ${detail}`) };
}
