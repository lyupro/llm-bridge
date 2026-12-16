/** Checks how doctor reports OW-116 catalog coverage for the configured runs root. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import { diagnose, renderDoctor } from '../../cli/doctor.mjs';
import { newRunId, publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { codexProbe, honestInstalledFixture, ownPackage, recordingCodexFixture, runsRootFixture } from './doctor-fixtures.mjs';

const BIN = fileURLToPath(new URL('../../bin/llm-bridge.mjs', import.meta.url));
const generation = 'doctor-fixture';
const activationFile = '.live-catalog-activation.json';
const snapshotFile = '.live-catalog.json';

async function writeSnapshot(root, entries) {
  const pairs = entries.map(({ locator, registrationIdentity }) => [locator, registrationIdentity ?? null]);
  const checksum = createHash('sha256').update(JSON.stringify(pairs), 'utf8').digest('hex');
  await fs.writeFile(path.join(root, snapshotFile), JSON.stringify({
    schema: 1, generation, checksum, entries,
  }), 'utf8');
}

function catalogRow(result) {
  return result.checks.find(({ key }) => key === 'liveCatalog');
}

for (const { mode, entries, status, value } of [
  { mode: 'legacy', status: 'ok', value: 'legacy (catalog not activated, hooks scan every run)' },
  { mode: 'catalog', entries: [], status: 'ok', value: 'idle (0 candidates)' },
  { mode: 'catalog', entries: [['p/one', null], ['p/two', null]], status: 'ok', value: 'candidates (2)' },
  { mode: 'catalog', status: 'warn', value: 'unknown (candidate count unavailable): catalog snapshot is missing' },
]) {
  test(`doctor displays live catalog coverage as ${value}`, async (t) => {
    const root = await runsRootFixture(t);
    const { host } = await honestInstalledFixture(t);
    await fs.writeFile(path.join(root, activationFile), JSON.stringify({ mode, generation }), 'utf8');
    if (entries) await writeSnapshot(root, entries.map(([locator]) => ({ locator })));

    const result = await diagnose({ host, codexProbe, currentPackage: ownPackage });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.checks.filter(({ key }) => key === 'liveCatalog'), [{ key: 'liveCatalog', status, value }]);
    const lines = renderDoctor(result).split('\n');
    const rootLine = lines.findIndex((line) => line.includes('runsRoot:'));
    assert.ok(rootLine >= 0);
    assert.equal(lines[rootLine + 1], `[${status}] liveCatalog: ${value}`);
  });
}

for (const activation of ['missing', 'legacy']) {
  test(`doctor skips the catalog API with ${activation} activation`, async (t) => {
    const root = await runsRootFixture(t);
    const { host } = await honestInstalledFixture(t);
    if (activation === 'legacy') {
      await fs.writeFile(path.join(root, activationFile), '{"mode":"legacy"}', 'utf8');
    }
    await fs.writeFile(path.join(host.brandRoot, 'lib', 'live-catalog-api.mjs'),
      'throw new Error("Legacy activation must skip this module");\n', 'utf8');

    const result = await diagnose({ host, codexProbe, currentPackage: ownPackage, reconcileCatalog: true });
    assert.deepEqual(catalogRow(result), {
      key: 'liveCatalog', status: 'ok', value: 'legacy (catalog not activated, hooks scan every run)',
    });
  });
}

test('diagnose stays read-only and the public doctor withdraws a terminal attempt before reporting', async (t) => {
  const root = await runsRootFixture(t);
  const { host } = await honestInstalledFixture(t);
  const locator = 'p/2026-12-11_152019.rid1_finished';
  const registrationIdentity = newRunId();
  const runDir = path.join(root, locator);
  await fs.mkdir(runDir, { recursive: true });
  publishRunId(runDir, registrationIdentity);
  await fs.writeFile(path.join(runDir, 'status.json'), '{"state":"finished"}', 'utf8');
  await fs.writeFile(path.join(root, activationFile), JSON.stringify({ mode: 'catalog', generation }), 'utf8');
  await writeSnapshot(root, [{ locator, registrationIdentity }]);
  const file = path.join(root, snapshotFile);
  const before = await fs.readFile(file, 'utf8');

  const options = { host, codexProbe, currentPackage: ownPackage };
  assert.equal(catalogRow(await diagnose(options)).value, 'candidates (1)');
  assert.equal(await fs.readFile(file, 'utf8'), before);

  const fake = await recordingCodexFixture(t);
  // OW-134b3b3a: run in this process, doctor wrote its sandbox record into the operator's own profile.
  const doctor = spawnSync(process.execPath, isolatedNodeArgs(makeAccountProfile(), [BIN, 'doctor', '--host', host.root]), {
    env: { ...process.env, LLM_BRIDGE_HOME: host.brandRoot, PATH: fake.path },
    encoding: 'utf8', windowsHide: true, timeout: 60_000,
  });
  assert.ifError(doctor.error);
  assert.equal(doctor.stderr, '');
  assert.match(doctor.stdout, /^\[ok\] liveCatalog: idle \(0 candidates\)$/m);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).entries, []);
  await fake.assertSandboxChecks(doctor.stdout);
});

test('doctor reports a mismatched home protocol and still renders other rows', async (t) => {
  const root = await runsRootFixture(t);
  const { host } = await honestInstalledFixture(t);
  await fs.writeFile(path.join(root, activationFile), JSON.stringify({ mode: 'catalog', generation }), 'utf8');
  await writeSnapshot(root, []);
  await fs.writeFile(path.join(host.brandRoot, 'lib', 'live-catalog-api.mjs'),
    'export const LIVE_CATALOG_PROTOCOL = 2;\n'
    + 'export function reconcileLiveCatalog() { throw new Error("Wrong protocol for reconciliation"); }\n'
    + 'export function liveCatalogCoverage() { throw new Error("Wrong protocol for coverage"); }\n', 'utf8');

  const result = await diagnose({ host, codexProbe, currentPackage: ownPackage, reconcileCatalog: true });
  const row = catalogRow(result);
  assert.equal(row.status, 'warn');
  assert.match(row.value, /^unavailable: .*LIVE_CATALOG_PROTOCOL must be 1\. Run llm-bridge update\.$/);
  assert.ok(row.value.includes(host.brandRoot));
  assert.doesNotMatch(row.value, /candidates/);
  assert.match(renderDoctor(result), /runsRoot:.*\n.*liveCatalog:.*\n.*liveRuns:.*\n.*projectRuns:/);
});

for (const validated of [true, false]) {
  test(`doctor warns on lock timeout with ${validated ? 'a validated count' : 'an unknown snapshot'}`, async (t) => {
    const root = await runsRootFixture(t);
    const { host } = await honestInstalledFixture(t);
    await fs.writeFile(path.join(root, activationFile), JSON.stringify({ mode: 'catalog', generation }), 'utf8');
    if (validated) await writeSnapshot(root, [{ locator: 'p/one' }]);
    let attempts = 0;
    const result = await diagnose({
      host, codexProbe, currentPackage: ownPackage, reconcileCatalog: true,
      catalogReconcileOptions: { acquireLock: async () => { attempts += 1; return { held: false }; } },
    });
    assert.equal(attempts, 1);
    assert.equal(result.exitCode, 0);
    const detail = validated ? 'candidates (1)' : 'unknown (candidate count unavailable): catalog snapshot is missing';
    assert.deepEqual(catalogRow(result), {
      key: 'liveCatalog', status: 'warn',
      value: `maintenance did not complete: Timed out waiting for live catalog root lock; ${detail}`,
    });
  });
}
