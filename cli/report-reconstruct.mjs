/** Reconstructs unattested Markdown from the recorded answer of one named run. */
import fs from 'node:fs';
import path from 'node:path';
import { AGENTS } from '../src/home/lib/agents.mjs';
import { CLI_NAMES } from '../src/home/lib/cli-names.mjs';
import { hasReadOnlyReport, REPORT_FILE } from '../src/home/lib/meta/report-publication.mjs';
import { renderReconstructedReport } from '../src/home/lib/runner/reconstructed-report.mjs';
import { publishReportDestination, reportFailure } from './report-destination.mjs';
import { checkStatus, fullRunFolder, isFullPath, readRunRecord, runFile } from './report-run-record.mjs';

const COMMAND = `${CLI_NAMES[0]} report reconstruct`;

function checkVerdict(meta) {
  if (Object.hasOwn(meta, 'report_sha256')) {
    throw new Error(`Run has a recorded report_sha256. Use ${CLI_NAMES[0]} report export <run> <path>.`);
  }
  if (meta.status !== 'OK') throw new Error('Run must have an OK verdict in meta.json.');
  if (meta.agent === 'codex-advisor' && !meta.phase) {
    throw new Error('A codex-advisor run must have a recorded phase in meta.json.');
  }
  if (!hasReadOnlyReport(meta.agent, meta.phase)) {
    throw new Error('The recorded role and phase do not support report reconstruction.');
  }
}

export function reportReconstruct({ run, destination }) {
  try {
    const runDir = fullRunFolder(run);
    const runName = path.basename(runDir);
    const meta = readRunRecord(runDir, 'meta.json');
    checkVerdict(meta);
    const status = readRunRecord(runDir, 'status.json');
    checkStatus(status, meta);
    if (!isFullPath(status.repo)) throw new Error('Run must record an absolute repository root in status.json.');

    const name = AGENTS[meta.agent].result;
    const source = fs.readFileSync(runFile(runDir, name));
    const report = renderReconstructedReport({ run: runName, name, bytes: source, meta });
    const { outcome, relativePath } = publishReportDestination({
      repo: status.repo, runDir, destination, bytes: Buffer.from(report, 'utf8'), action: 'reconstruction',
    });
    const action = outcome === 'published' ? 'Reconstructed' : 'Already reconstructed';
    const description = `${REPORT_FILE} from ${JSON.stringify(runName)} to ${JSON.stringify(relativePath)}`;
    return { exitCode: 0, output: `${action} ${description} (unattested).` };
  } catch (error) {
    return reportFailure(COMMAND, error);
  }
}
