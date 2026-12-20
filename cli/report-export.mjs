/** Exports a verified report and its attested companion into the recorded repository. */
// OW-097 D1: plan decisions cite a stable copy; transport pruning keeps report.md, so export works afterwards.
import path from 'node:path';
import { CLI_NAMES } from '../src/home/lib/cli-names.mjs';
import { readJsonFileSync } from '../src/home/lib/json-file.mjs';
import { hasReadOnlyReport, isReportSha256, REPORT_FILE } from '../src/home/lib/meta/report-publication.mjs';
import { readAttestedFile, readReportCompanion } from './report-companion.mjs';
import { oneLine, publishReportDestination, reportFailure } from './report-destination.mjs';
import { resolveRunFolder } from './run-lookup.mjs';

const COMMAND = `${CLI_NAMES[0]} report export`;

function readAttestedReport(runDir, meta) {
  const { agent, phase, status } = meta ?? {};
  if (agent === 'codex-advisor' && phase === 'scope') {
    throw new Error('A codex-advisor scope pass has no attested report.');
  }
  const canReconstruct = hasReadOnlyReport(agent, phase);
  if (agent !== 'codex-arbiter' && !canReconstruct) {
    throw new Error(`The recorded role (${agent ?? 'missing'}) has no attested report.`);
  }
  if (status !== 'OK') {
    throw new Error(`Run must have an OK verdict in meta.json (recorded: ${status ?? 'missing'}).`);
  }
  const hint = canReconstruct ? ` Use ${CLI_NAMES[0]} report reconstruct <absolute run folder> <path>.` : '';
  if (meta.report_unavailable) {
    const { stage, reason } = meta.report_unavailable;
    throw new Error(`Recorded report unavailable (${stage}): ${reason}${hint}`);
  }

  const { report_sha256: sha256 } = meta;
  const subject = Object.hasOwn(meta, 'probes_sha256') ? `${REPORT_FILE}: ` : '';
  if (sha256 === undefined) throw new Error(`${subject}Run predates report attestation: meta.json has no report_sha256.${hint}`);
  if (!isReportSha256(sha256)) throw new Error(`${subject}meta.json has an invalid report_sha256.`);
  return readAttestedFile(runDir, REPORT_FILE, sha256, 'report_sha256');
}

export async function reportExport({ run, destination, cwd = process.cwd(), runsRootPath }) {
  try {
    const lookup = resolveRunFolder({ command: 'report export', run, cwd, runsRootPath });
    if (lookup.error) return { exitCode: 1, output: oneLine(lookup.error) };
    const { runDir } = lookup;
    const meta = readJsonFileSync(path.join(runDir, 'meta.json'));
    const bytes = readAttestedReport(runDir, meta);
    const companionBytes = Object.hasOwn(meta, 'probes_sha256')
      ? readReportCompanion(runDir, bytes, meta.probes_sha256) : undefined;

    const { repo } = readJsonFileSync(path.join(runDir, 'status.json')) ?? {};
    const { outcome, relativePath, companionPath } = publishReportDestination({
      repo, runDir, destination, bytes, action: 'export', companionBytes,
    });
    const description = `${REPORT_FILE} from ${JSON.stringify(path.basename(runDir))} to ${JSON.stringify(relativePath)}`;
    const action = outcome === 'published' ? 'Exported' : 'Already exported';
    const companion = companionPath ? ` with ${JSON.stringify(companionPath)}` : '';
    return { exitCode: 0, output: `${action} ${description}${companion}.` };
  } catch (error) {
    return reportFailure(COMMAND, error);
  }
}
