/** Publishes the arbiter evidence files and returns their attestations for the verdict. */
import path from 'node:path';
import { collectReportProbes, PROBES_FILE, renderArbiterProbesReport, renderProbeSection } from '../runner/arbiter-probes-report.mjs';
import { renderArbiterReport } from '../runner/arbiter-report.mjs';
import { bindArbiterProbes } from './arbiter-probe-binding.mjs';
import { readJson } from './paths.mjs';
import { boundedReportReason, publishReport, REPORT_FILE } from './report-publication.mjs';
import { streamCaptureFacts } from './stream-capture.mjs';

export function publishArbiterReport({ runDir, result }) {
  let probesPublication;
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
      const run = path.basename(runDir);
      const probes = collectReportProbes(result.probes, receipts);
      // OW-143 D2 writes raw evidence first so the report can cite verified bytes or preserve them inline.
      if (probes.length) {
        probesPublication = publishReport({ runDir, name: PROBES_FILE, render: () => renderArbiterProbesReport(run, probes) });
      }
      return renderArbiterReport({
        run, revision: status.source_revision, task: input.task,
        evidence: input.evidence, result, receipts,
      }, renderProbeSection(probes, probesPublication));
    },
  });
  if (publication.ok) {
    const reportMeta = { report_sha256: publication.sha256 };
    if (probesPublication?.ok) {
      reportMeta.probes_sha256 = probesPublication.sha256;
    } else if (probesPublication) {
      const { stage, reason } = probesPublication;
      reportMeta.probes_unavailable = { stage, reason };
    }
    return { ok: true, reportMeta };
  }
  const { stage, reason } = publication;
  // OW-097 D4 used the same verdict reason for an unreadable target and a byte mismatch.
  const detail = stage === 'verification' ? 'bytes differ' : reason;
  return { ok: false, reason: boundedReportReason(`arbiter report ${stage} failed: ${detail}`) };
}
