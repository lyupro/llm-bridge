/** Generates the canonical Codex release list specified by Plan_86 D2. */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeRunBytesAtomic } from '../../src/home/lib/atomic-json.mjs';
import { decodeCheckRecord } from './codex-home-root-refusal-record.mjs';

export const DEFAULT_RECORDS_DIR = fileURLToPath(new URL('./codex-home-root-refusal-records', import.meta.url));
const defaultListFile = new URL('../../src/home/codex-home-root-refusal-releases.json', import.meta.url);
const scriptName = 'release-check:codex-home-root-refusal-releases';

export async function renderReleaseList(recordsDir) {
  const directory = recordsDir instanceof URL ? fileURLToPath(recordsDir) : recordsDir;
  let entries = [];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const records = new Map();
  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (!entry.isFile() || !entry.name.endsWith('.json')) throw new Error(`Expected a JSON record file at ${file}`);
    const record = decodeCheckRecord(file, await readFile(file, 'utf8'));
    if (records.has(record.id)) {
      throw new Error(`Duplicate record id ${record.id} in ${records.get(record.id).file} and ${file}`);
    }
    records.set(record.id, { ...record, file });
  }

  const admitted = new Map();
  // D4 keeps the lexicographically smallest UUID when checks agree on release-specific evidence.
  for (const id of [...records.keys()].sort()) {
    const { file, admission } = records.get(id);
    if (path.basename(file) !== `${id}.json`) throw new Error(`Record file name at ${file} does not match id ${id}`);
    if (!admission) continue;
    const { row, evidence } = admission;
    const previous = admitted.get(row.version);
    if (!previous) admitted.set(row.version, admission);
    else if (JSON.stringify(previous.evidence) !== JSON.stringify(evidence)) {
      throw new Error(`Conflicting evidence for ${row.versionLine} in records ${previous.row.checkRecordId} and ${id}`);
    }
  }
  const releases = [...admitted.keys()].sort().map((version) => admitted.get(version).row);
  return `${JSON.stringify({ schema: 1, releases }, null, 2)}\n`;
}

async function main(args) {
  const [mode = '--check'] = args;
  if (args.length > 1 || (mode !== '--check' && mode !== '--write')) {
    console.error(`Usage: npm run ${scriptName} -- [--check|--write]`);
    return 2;
  }

  const expected = await renderReleaseList(DEFAULT_RECORDS_DIR);
  if (mode === '--write') {
    writeRunBytesAtomic(fileURLToPath(defaultListFile), Buffer.from(expected, 'utf8'));
    return 0;
  }

  let reason = 'Release list byte mismatch';
  try {
    const actual = await readFile(defaultListFile);
    if (actual.equals(Buffer.from(expected, 'utf8'))) return 0;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    reason = 'Missing release list';
  }
  console.error(`${reason} at ${defaultListFile}. Regenerate with npm run ${scriptName} -- --write`);
  return 1;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
