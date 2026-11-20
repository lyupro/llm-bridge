/** Guards the public run contract so intentional changes receive a CHANGELOG entry and a reviewed snapshot diff (OW-098 D5). */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { renderRunContract } from '../../src/home/lib/runner/run-contract.mjs';
import {
  checkCommand,
  contractFingerprint,
  isSnapshotCurrent,
  regenerateCommand,
  renderSnapshot,
  repositoryRoot,
  snapshotFile,
  snapshotNote,
  snapshotPath,
} from './run-contract-snapshot.mjs';

function runGenerator(command) {
  const [, ...args] = command.split(' ');
  const result = spawnSync(process.execPath, args, {
    cwd: repositoryRoot,
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  return result;
}

test('the repository snapshot matches the current run contract byte for byte', () => {
  assert.ok(isSnapshotCurrent(readFileSync(snapshotFile)),
    `the public contract of run changed: write it in CHANGELOG, then regenerate\n${regenerateCommand}`);
});

test('the CHANGELOG records the current run contract fingerprint', () => {
  const changelog = readFileSync(new URL('../../CHANGELOG.md', import.meta.url), 'utf8');
  const label = `(run contract ${contractFingerprint(renderSnapshot())}; OW-098)`;

  assert.ok(changelog.includes(label),
    `the run contract changed without a CHANGELOG entry: write ${label}\n${checkCommand}`);
});

test('the snapshot records the versionless help with the repository note and LF endings', () => {
  const snapshot = readFileSync(snapshotFile, 'utf8');
  const manifest = new URL('../../package.json', import.meta.url);
  const { version } = JSON.parse(readFileSync(manifest, 'utf8'));
  const [note, blank, openingFence, ...lines] = snapshot.split('\n');

  assert.equal(note, snapshotNote);
  assert.equal(blank, '');
  assert.equal(openingFence, '```text');
  assert.deepEqual(lines.slice(-2), ['```', '']);
  assert.equal(lines.slice(0, -2).join('\n'), renderRunContract({ version: false }));
  assert.ok(!snapshot.includes('\r'));
  assert.ok(!snapshot.includes(version));
});

test('the freshness comparison rejects changed, missing, and CRLF snapshots', () => {
  const original = readFileSync(snapshotFile);
  const changed = Buffer.from(original);
  changed[0] ^= 1;
  const crlf = Buffer.from(original.toString('utf8').replaceAll('\n', '\r\n'), 'utf8');

  assert.equal(isSnapshotCurrent(changed), false);
  assert.equal(isSnapshotCurrent(original), true);
  assert.equal(isSnapshotCurrent(null), false);
  assert.equal(isSnapshotCurrent(crlf), false);
});

test('the check command reports the current fingerprint and preserves snapshot bytes', () => {
  const before = readFileSync(snapshotFile);
  const result = runGenerator(checkCommand);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stdout, `${snapshotPath} ${contractFingerprint(renderSnapshot())}\n`);
  assert.deepEqual(readFileSync(snapshotFile), before);
});

test('an unknown argument exits with a usage error and preserves snapshot bytes', () => {
  const before = readFileSync(snapshotFile);
  const result = runGenerator(`${regenerateCommand} --unknown`);

  assert.equal(result.status, 2, result.stderr || result.stdout);
  assert.match(result.stderr, /^Usage:/);
  assert.equal(result.stdout, '');
  assert.deepEqual(readFileSync(snapshotFile), before);
});
