/** Copies an attested report byte for byte to a Markdown path inside its recorded repository. */
// OW-097 D1: plan decisions cite a stable copy; transport pruning keeps report.md, so export works afterwards.
import fs from 'node:fs';
import path from 'node:path';
import { CLI_NAMES } from '../src/home/lib/cli-names.mjs';
import { readJsonFileSync } from '../src/home/lib/json-file.mjs';
import { hasReadOnlyReport, isReportSha256, matchesReportSha256, REPORT_FILE } from '../src/home/lib/meta/report-publication.mjs';
import { PUBLISH_CONFLICT, publishRunBytesOnce } from '../src/home/lib/publish-once.mjs';
import { resolveRunFolder } from './run-lookup.mjs';

const COMMAND = `${CLI_NAMES[0]} report export`;
const USAGE = `${COMMAND} <run> <path>`;
export const REPORT_EXPORT_HELP = {
  summary: 'Export an attested report from codex-arbiter, codex-scout, codex-advisor (advise), or codex-review',
  usage: [USAGE],
};

function contains(root, file) {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function checkLocation(file, repo, runDir) {
  if (!contains(repo, file)) throw new Error('Destination is outside the recorded repository.');
  if (contains(runDir, file)) throw new Error('Destination is inside the run folder.');
}

function entryAt(file) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function exportDirectory(repo, runDir, segments) {
  let current = repo;
  for (const segment of segments) {
    current = path.join(current, segment);
    checkLocation(current, repo, runDir);
    if (!entryAt(current)) {
      try {
        fs.mkdirSync(current);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
    current = fs.realpathSync.native(current);
    checkLocation(current, repo, runDir);
    if (!fs.statSync(current).isDirectory()) throw new Error('A destination parent is not a directory.');
  }
  return current;
}

function existingFile(file, repo, runDir) {
  if (!entryAt(file)) return null;
  const physical = fs.realpathSync.native(file);
  checkLocation(physical, repo, runDir);
  const entry = fs.statSync(physical);
  if (entry.isDirectory()) throw new Error('Destination is a directory.');
  if (!entry.isFile()) throw new Error('Destination must be a regular file.');
  return physical;
}

function readAttestedReport(runDir, meta) {
  const { agent, phase, status } = meta ?? {};
  if (agent === 'codex-advisor' && phase === 'scope') {
    throw new Error('A codex-advisor scope pass has no attested report.');
  }
  if (agent !== 'codex-arbiter' && !hasReadOnlyReport(agent, phase)) {
    throw new Error(`The recorded role (${agent ?? 'missing'}) has no attested report.`);
  }
  if (status !== 'OK') {
    throw new Error(`Run must have an OK verdict in meta.json (recorded: ${status ?? 'missing'}).`);
  }
  if (meta.report_unavailable) {
    const { stage, reason } = meta.report_unavailable;
    throw new Error(`Recorded report unavailable (${stage}): ${reason}`);
  }

  const name = REPORT_FILE;
  const { report_sha256: sha256 } = meta;
  if (sha256 === undefined) throw new Error('Run predates report attestation: meta.json has no report_sha256.');
  if (!isReportSha256(sha256)) throw new Error('meta.json has an invalid report_sha256.');

  const source = path.join(runDir, name);
  const sourceEntry = entryAt(source);
  if (!sourceEntry) throw new Error(`${name} is missing.`);
  if (!sourceEntry.isFile()) throw new Error(`Run must contain ${name} as a regular file.`);
  const bytes = fs.readFileSync(source);
  if (!matchesReportSha256(bytes, sha256)) {
    throw new Error(`${name} no longer matches meta.json#report_sha256.`);
  }
  return { name, bytes };
}

function oneLine(message) {
  return message.replace(/[\r\n\u2028\u2029]+/g, ' ');
}

export async function reportExport({ run, destination, cwd = process.cwd(), runsRootPath }) {
  try {
    const lookup = resolveRunFolder({ command: 'report export', run, cwd, runsRootPath });
    if (lookup.error) return { exitCode: 1, output: oneLine(lookup.error) };
    const { runDir } = lookup;
    const meta = readJsonFileSync(path.join(runDir, 'meta.json'));
    const report = readAttestedReport(runDir, meta);

    const { repo } = readJsonFileSync(path.join(runDir, 'status.json')) ?? {};
    if (typeof repo !== 'string' || !path.isAbsolute(repo)) {
      throw new Error('Run must record an absolute repository root in status.json.');
    }
    const target = path.resolve(repo, destination);
    if (!contains(repo, target)) throw new Error('Destination is outside the recorded repository.');
    const relative = path.relative(repo, target);
    if (!relative.endsWith('.md') || (process.platform === 'win32' && relative.includes(':'))) {
      throw new Error('Destination must be a Markdown file path ending in .md.');
    }
    const physicalRepo = fs.realpathSync.native(repo);
    const physicalRun = fs.realpathSync.native(runDir);
    const segments = relative.split(path.sep);
    const name = segments.pop();
    const parent = exportDirectory(physicalRepo, physicalRun, segments);
    const file = path.join(parent, name);
    checkLocation(file, physicalRepo, physicalRun);

    const relativePath = relative.split(path.sep).join('/');
    const description = `${report.name} from ${JSON.stringify(path.basename(runDir))} to ${JSON.stringify(relativePath)}`;
    const { outcome } = publishRunBytesOnce(file, report.bytes, {
      checkDestination(candidate) {
        // OW-142 D2 stages beside the checked parent and rechecks it before installing the link.
        const physicalParent = fs.realpathSync.native(parent);
        checkLocation(physicalParent, physicalRepo, physicalRun);
        if (physicalParent !== parent) throw new Error('Destination parent changed during export.');
        return existingFile(candidate, physicalRepo, physicalRun);
      },
      mapLinkError(error) {
        const reason = error.code ?? error.message;
        return new Error(`Cannot publish report with a non-replacing hard link on the destination volume (${reason}).`, { cause: error });
      },
    });
    const action = outcome === 'published' ? 'Exported' : 'Already exported';
    return { exitCode: 0, output: `${action} ${description}.` };
  } catch (error) {
    const message = error.code === PUBLISH_CONFLICT
      ? error.cause?.message ?? 'Destination already exists with different bytes.'
      : error.message;
    return { exitCode: 1, output: `${COMMAND}: ${oneLine(message)}` };
  }
}

export async function handleReport(argv, io) {
  if (argv[0] !== 'export' || argv.length !== 3) {
    io.error(`Usage: ${USAGE}`);
    return 2;
  }
  const result = await reportExport({ run: argv[1], destination: argv[2] });
  if (result.exitCode === 0) io.log(result.output);
  else io.error(result.output);
  return result.exitCode;
}
