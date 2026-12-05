/** Guards the release-list generation boundary in Plan_86 D2. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderReleaseList } from '../../scripts/release-check/codex-home-root-refusal-releases.mjs';
import { parseJsonText } from '../../src/home/lib/json-file.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
const entry = 'scripts/release-check/codex-home-root-refusal-releases.mjs';
const list = 'src/home/codex-home-root-refusal-releases.json';
const emptyList = Buffer.from('{\n  "schema": 1,\n  "releases": []\n}\n', 'utf8');
const fixtureId = '00000000-0000-4000-8000-000000000001';
const fixture = new URL(`./fixtures/codex-home-root-refusal-records/${fixtureId}.json`, import.meta.url);
const fixtureRaw = await readFile(fixture, 'utf8');

const freshRecord = () => parseJsonText(fixture, fixtureRaw);
const formatRecord = (record) => `${JSON.stringify(record, null, 2)}\n`;
const row = (version, checkRecordId) => ({ versionLine: `codex-cli ${version}`, version, checkRecordId });

async function writeRecord(directory, record) {
  await writeFile(path.join(directory, `${record.id}.json`), formatRecord(record), 'utf8');
}

function run(root, status, ...args) {
  const result = spawnSync(process.execPath, [path.join(root, entry), ...args], {
    cwd: root, shell: false, windowsHide: true, encoding: 'utf8', timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, status, result.stderr);
  return result.stderr;
}

test('missing and empty record directories both render the original empty list bytes', async () => {
  const root = makeTempTree('codex-refusal-render-');
  const records = path.join(root, 'records');
  assert.deepEqual(Buffer.from(await renderReleaseList(records), 'utf8'), emptyList);
  await mkdir(records);
  assert.deepEqual(Buffer.from(await renderReleaseList(records), 'utf8'), emptyList);
});

test('check mode passes on the real paths', () => {
  assert.equal(run(repositoryRoot, 0), '');
  assert.equal(run(repositoryRoot, 0, '--check'), '');
});

test('unknown arguments return exit 2 with the usage line', () => {
  assert.match(run(repositoryRoot, 2, '--unknown'), /^Usage: npm run release-check:codex-home-root-refusal-releases -- \[--check\|--write\]\r?\n$/);
});

test('the CLI replaces the list with canonical bytes only after the whole corpus validates', async () => {
  const root = makeTempTree('codex-refusal-generator-');
  const generatorPath = path.join(root, entry);
  const listPath = path.join(root, list);
  const recordsDir = path.join(path.dirname(generatorPath), 'codex-home-root-refusal-records');
  // Plan_86 D2 requires testing the real CLI defaults without writing into the shipped image.
  for (const relative of [entry, 'scripts/release-check/codex-home-root-refusal-record.mjs',
    'src/home/lib/atomic-json.mjs', 'src/home/lib/git-commit-id.mjs', 'src/home/lib/json-file.mjs',
    'src/home/lib/runner/codex-home-root-refusal-releases.mjs']) {
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(path.join(repositoryRoot, relative), target);
  }

  assert.match(run(root, 1, '--check'), /^Missing release list /);
  await assert.rejects(readFile(listPath), { code: 'ENOENT' });
  await writeFile(listPath, 'stale\r\n', 'utf8');
  assert.match(run(root, 1, '--check'), /^Release list byte mismatch /);
  assert.deepEqual(await readFile(listPath), Buffer.from('stale\r\n', 'utf8'));

  run(root, 0, '--write');
  assert.deepEqual(await readFile(listPath), emptyList);
  await mkdir(recordsDir);
  run(root, 0, '--check');

  await writeRecord(recordsDir, freshRecord());
  assert.match(run(root, 1, '--check'), /^Release list byte mismatch /);
  assert.deepEqual(await readFile(listPath), emptyList);
  run(root, 0, '--write');
  run(root, 0, '--check');
  const before = await readFile(listPath);
  assert.deepEqual(parseJsonText(listPath, before.toString('utf8')), { schema: 1, releases: [row('0.172.0', fixtureId)] });

  await writeFile(path.join(recordsDir, 'ffffffff-ffff-4fff-8fff-ffffffffffff.json'), '{ broken', 'utf8');
  for (const mode of ['--check', '--write']) {
    assert.match(run(root, 2, mode), /cannot parse .*ffffffff-ffff-4fff-8fff-ffffffffffff\.json/);
    assert.deepEqual(await readFile(listPath), before);
  }
});

test('an admitting record produces exactly one release row', async () => {
  const directory = makeTempTree('codex-refusal-admit-');
  await copyFile(fixture, path.join(directory, `${fixtureId}.json`));
  assert.deepEqual(parseJsonText('rendered list', await renderReleaseList(directory)), {
    schema: 1, releases: [row('0.172.0', fixtureId)],
  });
});

test('negative, inconclusive and missing-policy records contribute no rows', async () => {
  const directory = makeTempTree('codex-refusal-nonadmitting-');
  const negative = freshRecord();
  negative.homeRoot.exitStatus = 0;
  negative.homeRoot.receipt = negative.control.receipt;
  negative.homeRoot.afterHex = negative.witness.replacementHex;
  await writeRecord(directory, negative);

  const inconclusive = freshRecord();
  inconclusive.id = '00000000-0000-4000-8000-000000000002';
  inconclusive.homeRoot.receipt = null;
  await writeRecord(directory, inconclusive);

  const noPolicyEvidence = freshRecord();
  noPolicyEvidence.id = '00000000-0000-4000-8000-000000000003';
  delete noPolicyEvidence.policy.sharedWriteRootFilter;
  await writeRecord(directory, noPolicyEvidence);
  assert.deepEqual(Buffer.from(await renderReleaseList(directory), 'utf8'), emptyList);
});

test('equivalent checks use the smallest UUID and release rows sort by version text', async () => {
  const directory = makeTempTree('codex-refusal-order-');
  const retry = freshRecord();
  retry.id = '00000000-0000-4000-8000-000000000002';
  retry.checkedAt = '2026-12-05T00:00:00.000Z';
  retry.policy.sharedWriteRootFilter.effectiveGrants.sandboxCommand.reverse();
  await writeRecord(directory, retry);

  const earlierRelease = freshRecord();
  earlierRelease.id = '00000000-0000-4000-8000-000000000003';
  earlierRelease.codex.versionStdout = 'codex-cli 0.167.0';
  earlierRelease.policy.sharedWriteRootFilter.versionLine = 'codex-cli 0.167.0';
  await writeRecord(directory, earlierRelease);
  await writeRecord(directory, freshRecord());

  assert.deepEqual(parseJsonText('rendered list', await renderReleaseList(directory)), {
    schema: 1, releases: [row('0.167.0', earlierRelease.id), row('0.172.0', fixtureId)],
  });
});

test('conflicting binary or policy evidence for one admitted version stops generation', async (t) => {
  for (const [label, change] of [
    ['binary hash', (record) => {
      record.codex.sha256 = record.control.codexSha256 = record.homeRoot.codexSha256 = 'c'.repeat(64);
    }],
    ['policy revision', (record) => { record.policy.sharedWriteRootFilter.sourceRevision = '3'.repeat(40); }],
    ['effective grants', (record) => {
      const { effectiveGrants } = record.policy.sharedWriteRootFilter;
      effectiveGrants.sandboxCommand.push('another-root');
      effectiveGrants.modelTurn.push('another-root');
    }],
  ]) {
    await t.test(label, async () => {
      const directory = makeTempTree('codex-refusal-conflict-');
      const conflicting = freshRecord();
      conflicting.id = '00000000-0000-4000-8000-000000000002';
      change(conflicting);
      await writeRecord(directory, freshRecord());
      await writeRecord(directory, conflicting);
      await assert.rejects(renderReleaseList(directory), /Conflicting .*evidence for codex-cli 0\.172\.0/);
    });
  }
});

test('invalid corpus entries stop generation', async (t) => {
  const wrongName = '00000000-0000-4000-8000-000000000000.json';
  const incomplete = freshRecord();
  delete incomplete.control.afterHex;
  const cases = [
    ['malformed JSON', `${fixtureId}.json`, '{', /cannot parse/],
    ['unknown schema', `${fixtureId}.json`, formatRecord({ ...freshRecord(), schema: 2 }), /unknown check record schema/],
    ['ID and filename mismatch', wrongName, fixtureRaw, /file name .* does not match id/],
    ['duplicate ID', wrongName, fixtureRaw, /Duplicate record id/, true],
    ['missing launch field', `${fixtureId}.json`, formatRecord(incomplete), /record\.control\.afterHex is required/],
    ['duplicate nested key', `${fixtureId}.json`, fixtureRaw.replace('"osCode": 5,', '"osCode": 0, "os\\u0043ode": 5,'), /duplicate JSON key/],
    ['non-JSON file', 'stray.txt', fixtureRaw, /Expected a JSON record file/],
  ];
  for (const [label, file, contents, error, addValidRecord] of cases) {
    await t.test(label, async () => {
      const directory = makeTempTree('codex-refusal-invalid-');
      if (addValidRecord) await writeRecord(directory, freshRecord());
      await writeFile(path.join(directory, file), contents, 'utf8');
      await assert.rejects(renderReleaseList(directory), error);
    });
  }
  await t.test('directory named as a JSON record', async () => {
    const directory = makeTempTree('codex-refusal-nonfile-');
    await mkdir(path.join(directory, `${fixtureId}.json`));
    await assert.rejects(renderReleaseList(directory), /Expected a JSON record file/);
  });
});
