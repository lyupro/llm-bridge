/** Guards the release-list generation boundary in Plan_86 D2. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderReleaseList } from '../../scripts/release-check/codex-home-root-refusal-releases.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
const entry = 'scripts/release-check/codex-home-root-refusal-releases.mjs';
const list = 'src/home/codex-home-root-refusal-releases.json';
const committedList = path.join(repositoryRoot, list);

function run(root, status, ...args) {
  const result = spawnSync(process.execPath, [path.join(root, entry), ...args], {
    cwd: root, shell: false, windowsHide: true, encoding: 'utf8', timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, status, result.stderr);
  return result.stderr;
}

test('missing and empty record directories both render the committed bytes', async () => {
  const root = makeTempTree('codex-refusal-render-');
  const records = path.join(root, 'records');
  const expected = await readFile(committedList);
  assert.deepEqual(expected, Buffer.from('{\n  "schema": 1,\n  "releases": []\n}\n', 'utf8'));
  assert.deepEqual(Buffer.from(await renderReleaseList(records), 'utf8'), expected);
  await mkdir(records);
  assert.deepEqual(Buffer.from(await renderReleaseList(records), 'utf8'), expected);
});

test('check mode passes on the real paths', () => {
  assert.equal(run(repositoryRoot, 0), '');
  assert.equal(run(repositoryRoot, 0, '--check'), '');
});

test('unknown arguments return exit 2 with the usage line', () => {
  assert.match(run(repositoryRoot, 2, '--unknown'), /^Usage: npm run release-check:codex-home-root-refusal-releases -- \[--check\|--write\]\r?\n$/);
});

test('the CLI only writes canonical bytes in write mode with no record entries', async () => {
  const root = makeTempTree('codex-refusal-generator-');
  const generatorPath = path.join(root, entry);
  const listPath = path.join(root, list);
  const recordsDir = path.join(path.dirname(generatorPath), 'codex-home-root-refusal-records');
  // Plan_86 D2 requires testing the real CLI defaults without writing into the shipped image.
  await mkdir(path.dirname(generatorPath), { recursive: true });
  await copyFile(path.join(repositoryRoot, entry), generatorPath);
  await mkdir(path.dirname(listPath), { recursive: true });

  assert.match(run(root, 1, '--check'), /^Missing release list /);
  await assert.rejects(readFile(listPath), { code: 'ENOENT' });
  await writeFile(listPath, 'stale\r\n', 'utf8');
  assert.match(run(root, 1, '--check'), /^Release list byte mismatch /);
  assert.deepEqual(await readFile(listPath), Buffer.from('stale\r\n', 'utf8'));

  run(root, 0, '--write');
  const before = await readFile(listPath);
  assert.deepEqual(before, await readFile(committedList));
  await mkdir(recordsDir);
  run(root, 0, '--check');

  await writeFile(path.join(recordsDir, 'stray.txt'), 'unexpected entry', 'utf8');
  for (const mode of ['--check', '--write']) {
    assert.match(run(root, 2, mode), /S4 record decoder does not exist yet/);
    assert.deepEqual(await readFile(listPath), before);
  }
});
