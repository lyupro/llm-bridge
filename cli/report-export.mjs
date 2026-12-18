/** Copies an attested report byte for byte to a Markdown path inside its recorded repository. */
// OW-097 D1: plan decisions cite a stable copy; transport pruning keeps report.md, so export works afterwards.
import fs from 'node:fs';
import path from 'node:path';
import { CLI_NAMES } from '../src/home/lib/cli-names.mjs';
import { readJsonFileSync } from '../src/home/lib/json-file.mjs';
import { hasReadOnlyReport, isReportSha256, matchesReportSha256, REPORT_FILE } from '../src/home/lib/meta/report-publication.mjs';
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

  const name = REPORT_FILE;
  const { report_sha256: sha256 } = meta;
  if (sha256 === undefined) throw new Error(`Run predates report attestation: meta.json has no report_sha256.${hint}`);
  if (!isReportSha256(sha256)) throw new Error('meta.json has an invalid report_sha256.');

  const source = path.join(runDir, name);
  const sourceEntry = fs.lstatSync(source, { throwIfNoEntry: false });
  if (!sourceEntry) throw new Error(`${name} is missing.`);
  if (!sourceEntry.isFile()) throw new Error(`Run must contain ${name} as a regular file.`);
  const bytes = fs.readFileSync(source);
  if (!matchesReportSha256(bytes, sha256)) {
    throw new Error(`${name} no longer matches meta.json#report_sha256.`);
  }
  return { name, bytes };
}

export async function reportExport({ run, destination, cwd = process.cwd(), runsRootPath }) {
  try {
    const lookup = resolveRunFolder({ command: 'report export', run, cwd, runsRootPath });
    if (lookup.error) return { exitCode: 1, output: oneLine(lookup.error) };
    const { runDir } = lookup;
    const meta = readJsonFileSync(path.join(runDir, 'meta.json'));
    const report = readAttestedReport(runDir, meta);

    const { repo } = readJsonFileSync(path.join(runDir, 'status.json')) ?? {};
    const { outcome, relativePath } = publishReportDestination({ repo, runDir, destination, bytes: report.bytes, action: 'export' });
    const description = `${report.name} from ${JSON.stringify(path.basename(runDir))} to ${JSON.stringify(relativePath)}`;
    const action = outcome === 'published' ? 'Exported' : 'Already exported';
    return { exitCode: 0, output: `${action} ${description}.` };
  } catch (error) {
    return reportFailure(COMMAND, error);
  }
}
