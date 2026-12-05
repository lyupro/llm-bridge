/** Protects the host-tool acceptance rule and canonical release bytes in Plan_84 D4. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RECORDS_DIR, newAttempt, writeAttempt } from '../../scripts/release-check/host-tool-record.mjs';
import {
  acceptedVersions, checkAllowlist, readAttempts, renderAllowlist, writeAllowlist,
} from '../../scripts/release-check/host-tool-versions.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const emptyText = '{\n  "schema": 1,\n  "accepted": []\n}\n';

function attempt({ host = 'opencode', version = '1.9.0', V = 'verified', R = 'verified', A = 'verified' } = {}) {
  return newAttempt({
    host,
    host_version: version,
    platform: 'linux',
    probe_revision: 'a'.repeat(40),
    bridge_version: '0.8.3',
    verdicts: {
      V: { outcome: V, reason: V === 'verified' ? 'verbatim-match' : 'verbatim-mismatch' },
      R: { outcome: R, reason: R === 'verified' ? 'refusal-returned' : 'missing-side-effect-evidence' },
      A: { outcome: A, reason: A === 'verified' ? 'same-run-attached' : 'observation-skipped' },
    },
  });
}

function tempPaths() {
  const root = makeTempTree('host-tool-versions-');
  return { recordsDir: path.join(root, 'records'), listPath: path.join(root, 'host-tool-versions.json') };
}

test('only an attempt with all three observations verified accepts a version', () => {
  assert.deepEqual(acceptedVersions([
    attempt({ version: '1.0.0', V: 'failed' }),
    attempt({ version: '1.0.1', R: 'inconclusive' }),
    attempt({ version: '1.0.2', A: 'skipped' }),
    attempt({ version: '1.0.3-rc.01' }),
  ]), [{ host: 'opencode', version: '1.0.3-rc.01' }]);
});

test('partial attempts do not combine and verified duplicates collapse', () => {
  // The advice pre-mortem calls for separate attempts so a per-pair verdict merge fails here.
  const partial = [attempt({ R: 'inconclusive', A: 'skipped' }), attempt({ V: 'failed' })];
  assert.deepEqual(acceptedVersions(partial), []);
  assert.deepEqual(acceptedVersions([attempt(), ...partial, attempt()]), [{ host: 'opencode', version: '1.9.0' }]);
});

test('host and version ordering uses code units', () => {
  // Plan_84 D4 requires a fixed comparator. A synthetic mixed-case host distinguishes collation in this unit test.
  assert.deepEqual(acceptedVersions([
    attempt(),
    attempt({ host: 'claude-code' }),
    attempt({ version: '1.10.0' }),
    attempt({ host: 'OpenCode' }),
  ]), [
    { host: 'OpenCode', version: '1.9.0' },
    { host: 'claude-code', version: '1.9.0' },
    { host: 'opencode', version: '1.10.0' },
    { host: 'opencode', version: '1.9.0' },
  ]);
});

test('rendering uses the exact UTF-8 bytes specified by Plan_84 D4', () => {
  assert.deepEqual(Buffer.from(renderAllowlist([]), 'utf8'), Buffer.from(emptyText, 'utf8'));
  const twoEntries = [
    '{',
    '  "schema": 1,',
    '  "accepted": [',
    '    {',
    '      "host": "claude-code",',
    '      "version": "2.0.0"',
    '    },',
    '    {',
    '      "host": "opencode",',
    '      "version": "1.9.0"',
    '    }',
    '  ]',
    '}',
    '',
  ].join('\n');
  const rendered = renderAllowlist([attempt(), attempt({ host: 'claude-code', version: '2.0.0' })]);
  assert.deepEqual(Buffer.from(rendered, 'utf8'), Buffer.from(twoEntries, 'utf8'));
});

test('readAttempts handles missing folders and reads every valid JSON record', async () => {
  const { recordsDir } = tempPaths();
  assert.deepEqual(await readAttempts(recordsDir), []);
  const first = attempt();
  const second = attempt({ V: 'failed' });
  await writeAttempt(first, { recordsDir });
  await writeFile(path.join(recordsDir, 'with-bom.json'), `\uFEFF${JSON.stringify(second)}`, 'utf8');
  const records = await readAttempts(recordsDir);
  assert.equal(records.length, 2);
  assert.deepEqual(records.find(({ id }) => id === first.id), first);
  assert.deepEqual(records.find(({ id }) => id === second.id), second);
});

const brokenEntries = [
  ['notes.txt', (file) => writeFile(file, 'stray file', 'utf8'), 'Expected a JSON attempt file'],
  ['nested.json', (file) => mkdir(file), 'Expected a JSON attempt file'],
  ['bad-json.json', (file) => writeFile(file, '{', 'utf8'), 'cannot parse'],
  ['invalid.json', (file) => writeFile(file, JSON.stringify(attempt({ version: 'bad' })), 'utf8'), 'record.host_version has an invalid value'],
];

for (const [name, create, diagnostic] of brokenEntries) {
  test(`readAttempts rejects ${name} and names it in the error`, async () => {
    const { recordsDir } = tempPaths();
    await writeAttempt(attempt(), { recordsDir });
    await create(path.join(recordsDir, name));
    await assert.rejects(readAttempts(recordsDir), (error) => {
      assert.ok(error.message.includes(name), error.message);
      assert.ok(error.message.includes(diagnostic), error.message);
      return true;
    });
  });
}

test('checkAllowlist reports missing or stale output and leaves the file alone', async () => {
  const paths = tempPaths();
  assert.deepEqual(await checkAllowlist(paths), { ok: false, reason: `Missing allowlist at ${paths.listPath}` });
  await assert.rejects(readFile(paths.listPath), { code: 'ENOENT' });
  await writeAllowlist(paths);
  const before = await readFile(paths.listPath);
  assert.deepEqual(before, Buffer.from(emptyText, 'utf8'));
  assert.deepEqual(await checkAllowlist(paths), { ok: true });

  const record = attempt();
  await writeAttempt(record, paths);
  // The advice pre-mortem requires stale output to fail without being regenerated by the check.
  assert.deepEqual(await checkAllowlist(paths), { ok: false, reason: `Allowlist byte mismatch at ${paths.listPath}` });
  assert.deepEqual(await readFile(paths.listPath), before);
  await writeAllowlist(paths);
  assert.deepEqual(await readFile(paths.listPath), Buffer.from(renderAllowlist([record]), 'utf8'));
  assert.deepEqual(await checkAllowlist(paths), { ok: true });
});

test('checkAllowlist rejects newline and BOM differences in otherwise identical output', async () => {
  const paths = tempPaths();
  for (const text of [emptyText.slice(0, -1), `${emptyText}\n`, emptyText.replaceAll('\n', '\r\n'), `\uFEFF${emptyText}`]) {
    await writeFile(paths.listPath, text, 'utf8');
    assert.deepEqual(await checkAllowlist(paths), { ok: false, reason: `Allowlist byte mismatch at ${paths.listPath}` });
    assert.deepEqual(await readFile(paths.listPath), Buffer.from(text, 'utf8'));
  }
});

test('the committed allowlist matches the default attempt records offline', async () => {
  const listPath = fileURLToPath(new URL('../../src/home/host-tool-versions.json', import.meta.url));
  const result = await checkAllowlist({ recordsDir: DEFAULT_RECORDS_DIR, listPath });
  assert.equal(result.ok, true, result.reason);
});

test('the CLI reports match, missing or stale output, and invalid records with distinct exit codes', async () => {
  const root = makeTempTree('host-tool-versions-cli-');
  const recordsDir = path.join(root, 'scripts/release-check/host-tool-records');
  const listPath = path.join(root, 'src/home/host-tool-versions.json');
  const entry = 'scripts/release-check/host-tool-versions.mjs';
  // Plan_84 D4 checks the real defaults inside an isolated copy so CLI writes stay in the test tree.
  for (const file of [entry, 'scripts/release-check/host-tool-record.mjs', 'src/home/lib/git-commit-id.mjs',
    'src/home/lib/json-file.mjs']) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(new URL(`../../${file}`, import.meta.url), target);
  }

  function run(status, ...args) {
    const result = spawnSync(process.execPath, [path.join(root, entry), ...args], {
      cwd: path.dirname(listPath), shell: false, windowsHide: true, encoding: 'utf8', timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null, result.stderr);
    assert.equal(result.status, status, result.stderr);
    return result.stderr;
  }

  assert.match(run(1), /^Missing allowlist .*\. Regenerate with npm run release-check:host-tool-versions -- --write\r?\n$/);
  await assert.rejects(readFile(listPath), { code: 'ENOENT' });
  run(0, '--write');
  const emptyBytes = await readFile(listPath);
  assert.deepEqual(emptyBytes, Buffer.from(emptyText, 'utf8'));
  run(0, '--check');
  await writeAttempt(attempt(), { recordsDir });
  assert.match(run(1, '--check'), /^Allowlist byte mismatch .*\. Regenerate with npm run release-check:host-tool-versions -- --write\r?\n$/);
  assert.deepEqual(await readFile(listPath), emptyBytes);

  run(0, '--write');
  const updatedBytes = await readFile(listPath);
  const result = await checkAllowlist({ recordsDir, listPath });
  assert.deepEqual(result, { ok: true });
  run(0);
  assert.deepEqual(await readFile(listPath), updatedBytes);
  await writeFile(path.join(recordsDir, 'broken.json'), '{', 'utf8');
  assert.match(run(2, '--check'), /cannot parse .*broken\.json/);
  assert.match(run(2, '--write'), /cannot parse .*broken\.json/);
  assert.deepEqual(await readFile(listPath), updatedBytes);
});
