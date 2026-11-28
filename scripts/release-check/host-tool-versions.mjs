/** Generates and checks the canonical host-tool allowlist required by Plan_84 D4. */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseJsonText } from '../../src/home/lib/json-file.mjs';
import { DEFAULT_RECORDS_DIR, validateAttempt } from './host-tool-record.mjs';

const defaultListPath = fileURLToPath(new URL('../../src/home/host-tool-versions.json', import.meta.url));

export async function readAttempts(recordsDir) {
  let entries;
  try {
    entries = await readdir(recordsDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }

  const attempts = [];
  for (const entry of entries) {
    const file = path.join(recordsDir, entry.name);
    // Plan_84 D4 makes stray entries and broken attempts release blockers.
    if (!entry.isFile() || !entry.name.endsWith('.json')) {
      throw new Error(`Expected a JSON attempt file at ${file}`);
    }
    const attempt = parseJsonText(file, await readFile(file, 'utf8'));
    const problems = validateAttempt(attempt);
    if (problems.length) throw new Error(`Invalid host-tool attempt in ${file}: ${problems.join(', ')}`);
    attempts.push(attempt);
  }
  return attempts;
}

function compareCodeUnits(a, b) {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

export function acceptedVersions(attempts) {
  const pairs = new Map();
  for (const { host, host_version: version, verdicts } of attempts) {
    // The Plan_84 D4 advice pre-mortem caught the risk of merging partial verdicts.
    if (['V', 'R', 'A'].every((key) => verdicts[key].outcome === 'verified')) {
      pairs.set(JSON.stringify([host, version]), { host, version });
    }
  }
  return [...pairs.values()].sort((a, b) => compareCodeUnits(a.host, b.host) || compareCodeUnits(a.version, b.version));
}

export function renderAllowlist(attempts) {
  return `${JSON.stringify({ schema: 1, accepted: acceptedVersions(attempts) }, null, 2)}\n`;
}

export async function checkAllowlist({ recordsDir, listPath }) {
  const expected = Buffer.from(renderAllowlist(await readAttempts(recordsDir)), 'utf8');
  let actual;
  try {
    actual = await readFile(listPath);
  } catch (error) {
    if (error.code === 'ENOENT') return { ok: false, reason: `Missing allowlist at ${listPath}` };
    throw error;
  }
  if (!actual.equals(expected)) return { ok: false, reason: `Allowlist byte mismatch at ${listPath}` };
  return { ok: true };
}

export async function writeAllowlist({ recordsDir, listPath }) {
  await writeFile(listPath, renderAllowlist(await readAttempts(recordsDir)), 'utf8');
}

async function main(args) {
  const [mode = '--check'] = args;
  if (args.length > 1 || (mode !== '--check' && mode !== '--write')) {
    console.error('Usage: npm run release-check:host-tool-versions -- [--check|--write]');
    return 2;
  }

  const paths = { recordsDir: DEFAULT_RECORDS_DIR, listPath: defaultListPath };
  if (mode === '--write') {
    await writeAllowlist(paths);
    return 0;
  }

  const result = await checkAllowlist(paths);
  if (result.ok) return 0;
  console.error(`${result.reason}. Regenerate with npm run release-check:host-tool-versions -- --write`);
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
