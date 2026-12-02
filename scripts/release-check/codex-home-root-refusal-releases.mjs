/** Generates the canonical Codex release list specified by Plan_86 D2. */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const defaultRecordsDir = new URL('./codex-home-root-refusal-records/', import.meta.url);
const defaultListFile = new URL('../../src/home/codex-home-root-refusal-releases.json', import.meta.url);
const scriptName = 'release-check:codex-home-root-refusal-releases';

export async function renderReleaseList(recordsDir) {
  let entries = [];
  try {
    entries = await readdir(recordsDir);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  // Plan_86 D2 prevents the empty bootstrap from silently hiding a check submitted before S4.
  if (entries.length > 0) {
    throw new Error('Found entries in the Codex home-root refusal records directory. The S4 record decoder does not exist yet.');
  }
  return `${JSON.stringify({ schema: 1, releases: [] }, null, 2)}\n`;
}

async function main(args) {
  const [mode = '--check'] = args;
  if (args.length > 1 || (mode !== '--check' && mode !== '--write')) {
    console.error(`Usage: npm run ${scriptName} -- [--check|--write]`);
    return 2;
  }

  const expected = await renderReleaseList(defaultRecordsDir);
  if (mode === '--write') {
    await writeFile(defaultListFile, expected, 'utf8');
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
