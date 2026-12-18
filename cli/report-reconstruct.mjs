/** Reconstructs unattested Markdown from the recorded answer of one named run. */
import fs from 'node:fs';
import path from 'node:path';
import { AGENTS } from '../src/home/lib/agents.mjs';
import { CLI_NAMES } from '../src/home/lib/cli-names.mjs';
import { readJsonFileSync } from '../src/home/lib/json-file.mjs';
import { hasReadOnlyReport, REPORT_FILE } from '../src/home/lib/meta/report-publication.mjs';
import { renderReconstructedReport } from '../src/home/lib/runner/reconstructed-report.mjs';
import { publishReportDestination, reportFailure } from './report-destination.mjs';

const COMMAND = `${CLI_NAMES[0]} report reconstruct`;

function isFullPath(value) {
  // A Windows path such as \runs\one still depends on the caller's current drive.
  return typeof value === 'string' && path.isAbsolute(value) &&
    (process.platform !== 'win32' || path.parse(value).root.length > 1);
}

function runFile(runDir, name) {
  const file = path.join(runDir, name);
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!entry) throw new Error(`${name} is missing.`);
  if (!entry.isFile()) throw new Error(`Run must contain ${name} as a regular file.`);
  return file;
}

function readRunRecord(runDir, name) {
  const record = readJsonFileSync(runFile(runDir, name));
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new Error(`${name} must contain a run record.`);
  }
  return record;
}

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

function checkStatus(status, meta) {
  if (status.state === 'running') throw new Error('status.json still records the run as running.');
  // Older status records may leave out individual facts that are present in the verdict.
  for (const key of ['agent', 'phase', 'status']) {
    if (Object.hasOwn(status, key) && (status[key] ?? null) !== (meta[key] ?? null)) {
      throw new Error(`status.json#${key} contradicts meta.json#${key}.`);
    }
  }
}

export function reportReconstruct({ run, destination }) {
  try {
    // OW-142 D3 uses only the supplied run path because name lookup starts git and inspects siblings.
    if (!isFullPath(run)) {
      throw new Error('Pass the full path to the run folder.');
    }
    const runDir = path.resolve(run);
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
