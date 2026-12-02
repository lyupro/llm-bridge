/** Guards the release identity contract in Plan_86 D2. */
import assert from 'node:assert/strict';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  lookupRelease, parseCodexReleaseLine, readReleaseList,
} from '../../src/home/lib/runner/codex-home-root-refusal-releases.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const stable = {
  versionLine: 'codex-cli 0.167.0',
  version: '0.167.0',
  checkRecordId: '01234567-89ab-4cde-8123-456789abcdef',
};
const preview = {
  versionLine: 'codex-cli 0.167.0-rc.2+Win.01',
  version: '0.167.0-rc.2+Win.01',
  checkRecordId: 'fedcba98-7654-4321-8cde-0123456789ab',
};

function listText(...releases) {
  return JSON.stringify({ schema: 1, releases });
}

async function fixture(raw) {
  const file = path.join(makeTempTree('codex-refusal-reader-'), 'releases.json');
  if (raw !== undefined) await writeFile(file, raw, 'utf8');
  return file;
}

test('parses a literal release line with each allowed terminator', () => {
  for (const version of [stable.version, preview.version, '0.167.0-01x', '0.167.0+build']) {
    const versionLine = `codex-cli ${version}`;
    for (const terminator of ['', '\n', '\r\n']) {
      assert.deepEqual(parseCodexReleaseLine(`${versionLine}${terminator}`), { versionLine, version });
    }
  }
});

test('rejects stdout outside the single-line strict SemVer grammar', () => {
  for (const stdout of [
    `${stable.versionLine} `, ` ${stable.versionLine}`, `${stable.versionLine}\nother`,
    `${stable.versionLine}\n\n`, `${stable.versionLine}\r`, `${stable.versionLine}\u2028`,
    'Codex-cli 0.167.0', 'codex-cli v0.167.0', 'codex-cli 0.167', 'codex-cli 0.167.0 extra',
    'codex-cli 00.167.0', 'codex-cli 0.0167.0', 'codex-cli 0.167.00', 'codex-cli 0.167.0-rc.02',
    'codex-cli 0.167.0-rc..2', 'codex-cli 0.167.0+Win.', 'codex-cli 0.167.0+win_64',
    null, undefined,
  ]) {
    assert.equal(parseCodexReleaseLine(stdout), null, JSON.stringify(stdout));
  }
});

test('the shipped list is readable with no admitted releases', async () => {
  assert.deepEqual(await readReleaseList(), { state: 'readable', releases: [] });
  assert.deepEqual(await lookupRelease({ stdout: stable.versionLine }), { state: 'unlisted' });
});

test('the reader uses its own home image on every lookup', async () => {
  const home = makeTempTree('codex-refusal-home-image-');
  const entry = 'lib/runner/codex-home-root-refusal-releases.mjs';
  const readerPath = path.join(home, entry);
  await mkdir(path.dirname(readerPath), { recursive: true });
  for (const relativePath of [entry, 'lib/json-file.mjs']) {
    await copyFile(new URL(`../../src/home/${relativePath}`, import.meta.url), path.join(home, relativePath));
  }
  const installed = await import(pathToFileURL(readerPath).href);
  const listPath = path.join(home, 'codex-home-root-refusal-releases.json');
  const query = { stdout: stable.versionLine };
  assert.deepEqual(await installed.lookupRelease(query), { state: 'unreadable', reason: 'missing-file' });
  await writeFile(listPath, listText(stable), 'utf8');
  assert.deepEqual(await installed.lookupRelease(query), { state: 'listed', release: stable });
  // Plan_86 D2 disables a previously listed release as soon as the installed data becomes invalid.
  await writeFile(listPath, '{', 'utf8');
  assert.deepEqual(await installed.lookupRelease(query), { state: 'unreadable', reason: 'invalid-json' });
});

test('lookup requires exact release identity including prerelease case and build metadata', async () => {
  const stableFile = await fixture(listText(stable));
  const previewFile = await fixture(listText(preview));
  assert.deepEqual(await lookupRelease({ stdout: `${stable.versionLine}\r\n`, file: stableFile }), { state: 'listed', release: stable });
  assert.deepEqual(await lookupRelease({ stdout: `${preview.versionLine}\n`, file: previewFile }), { state: 'listed', release: preview });
  for (const [file, stdout] of [
    [stableFile, preview.versionLine], [stableFile, `${stable.versionLine}\n\n`],
    [previewFile, stable.versionLine], [previewFile, 'codex-cli 0.167.0-rc.2'],
    [previewFile, 'codex-cli 0.167.0-rc.2+win.01'], [previewFile, 'codex-cli 0.167.0-rc.2+Win.02'],
  ]) {
    assert.deepEqual(await lookupRelease({ stdout, file }), { state: 'unlisted' }, stdout);
  }
});

test('a path that cannot be read as a file has a stable unreadable state', async () => {
  const file = makeTempTree('codex-refusal-not-a-file-');
  const expected = { state: 'unreadable', reason: 'read-failed' };
  assert.deepEqual(await readReleaseList({ file }), expected);
  assert.deepEqual(await lookupRelease({ stdout: stable.versionLine, file }), expected);
});

const unreadableCases = [
  ['missing file', undefined, 'missing-file'],
  ['invalid JSON', '{', 'invalid-json'],
  ['duplicate root key', '{"schema":0,"schema":1,"releases":[]}', 'duplicate-key'],
  ['duplicate escaped row key', listText(stable).replace('"version":', '"versi\\u006fn":"wrong","version":'), 'duplicate-key'],
  ['wrong schema', '{"schema":"1","releases":[]}', 'invalid-list'],
  ['extra root key', '{"schema":1,"releases":[],"extra":true}', 'invalid-list'],
  ['non-array releases', '{"schema":1,"releases":{}}', 'invalid-list'],
  ['non-object row', listText(null), 'invalid-row'],
  ['extra row key', listText({ ...stable, extra: true }), 'invalid-row'],
  ['missing row key', listText({ versionLine: stable.versionLine, version: stable.version }), 'invalid-row'],
  ['non-string version', listText({ ...stable, version: 167 }), 'invalid-row'],
  ['empty version', listText({ ...stable, version: '' }), 'invalid-row'],
  ['version mismatch', listText({ ...stable, version: preview.version }), 'invalid-row'],
  ['broken row after a match', listText(stable, { ...preview, versionLine: `${preview.versionLine}\n` }), 'invalid-row'],
  ['malformed UUID', listText({ ...stable, checkRecordId: 'wrong' }), 'invalid-row'],
  ['uppercase UUID', listText({ ...stable, checkRecordId: stable.checkRecordId.toUpperCase() }), 'invalid-row'],
  ['duplicate row', listText(stable, stable), 'duplicate-version-line'],
  ['duplicate line with a different UUID', listText(stable, { ...stable, checkRecordId: preview.checkRecordId }), 'duplicate-version-line'],
  ['duplicate UUID with a different line', listText(stable, { ...preview, checkRecordId: stable.checkRecordId }), 'duplicate-check-record-id'],
];

for (const [name, raw, reason] of unreadableCases) {
  test(`treats the whole list as unreadable for ${name}`, async () => {
    const file = await fixture(raw);
    const expected = { state: 'unreadable', reason };
    assert.deepEqual(await readReleaseList({ file }), expected);
    assert.deepEqual(await lookupRelease({ stdout: stable.versionLine, file }), expected);
    assert.deepEqual(await lookupRelease({ stdout: 'malformed stdout', file }), expected);
  });
}
