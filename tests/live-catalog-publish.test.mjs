/** Verifies that OW-116 catalog writes are serialized and publish only valid changes. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { directoryDigest, kernelLockAddress } from '../src/home/lib/kernel-lock.mjs';
import { applyLiveCatalogChange } from '../src/home/lib/live-catalog-publish.mjs';
import { catalogChecksum, MAX_ENTRIES, readLiveCatalog, SNAPSHOT_FILE } from '../src/home/lib/live-catalog.mjs';
import { makeTempTree } from './temp-tree.mjs';

const ACTIVATION_FILE = '.live-catalog-activation.json';
const GENERATION = 'cutover-1';
const ENTRY = { locator: 'demo/first', registrationIdentity: 'a0b1c2d3-e4f5-4678-9012-abcdef012345' };
const ENROLL = { kind: 'enroll', ...ENTRY };
const WITHDRAW = { kind: 'withdraw', ...ENTRY };
const OTHER_IDENTITY = 'b0b1c2d3-e4f5-4678-9012-abcdef012345';
const FIXED_TIME = new Date('2020-01-01T00:00:00.000Z');

function writeJson(root, file, value) {
  fs.writeFileSync(path.join(root, file), JSON.stringify(value, null, 2), 'utf8');
}

function snapshot(entries) {
  return { schema: 1, generation: GENERATION, checksum: catalogChecksum(entries), entries };
}

function managedRoot(initialSnapshot = snapshot([])) {
  const root = makeTempTree('live-catalog-publish-');
  writeJson(root, ACTIVATION_FILE, { mode: 'catalog', generation: GENERATION });
  writeJson(root, SNAPSHOT_FILE, initialSnapshot);
  return root;
}

function rememberFiles(root) {
  // Distinguish a rewrite with identical bytes even on a filesystem with coarse timestamps.
  for (const name of fs.readdirSync(root)) fs.utimesSync(path.join(root, name), FIXED_TIME, FIXED_TIME);
  return fileState(root);
}

function fileState(root) {
  return fs.readdirSync(root).sort().map((name) => {
    const file = path.join(root, name);
    return { name, bytes: fs.readFileSync(file), mtimeMs: fs.statSync(file).mtimeMs };
  });
}

for (const mode of ['missing activation', 'legacy activation']) {
  test(`${mode} leaves catalog files untouched`, async () => {
    const root = makeTempTree('live-catalog-publish-legacy-');
    if (mode === 'legacy activation') writeJson(root, ACTIVATION_FILE, { mode: 'legacy' });
    writeJson(root, SNAPSHOT_FILE, { invalid: true });
    const before = rememberFiles(root);

    for (const change of [ENROLL, WITHDRAW, { kind: 'reconcile' }]) {
      assert.deepEqual(await applyLiveCatalogChange(root, change, {
        acquireLock: () => assert.fail('legacy root requested the catalog lock'),
      }), { applied: false, coverage: 'legacy' });
    }
    assert.deepEqual(fileState(root), before);
  });
}

test('enrollment and withdrawal round-trip through the catalog reader', async () => {
  const root = managedRoot();
  const activation = fs.readFileSync(path.join(root, ACTIVATION_FILE));

  assert.deepEqual(await applyLiveCatalogChange(root, ENROLL), { applied: true, changed: true, withdrawn: [] });
  assert.deepEqual(readLiveCatalog(root), { coverage: 'candidates', generation: GENERATION, entries: [ENTRY] });
  assert.deepEqual(await applyLiveCatalogChange(root, WITHDRAW), { applied: true, changed: true });
  assert.deepEqual(readLiveCatalog(root), { coverage: 'idle', generation: GENERATION });
  assert.deepEqual(fs.readFileSync(path.join(root, ACTIVATION_FILE)), activation);
  assert.deepEqual(fs.readdirSync(root).sort(), [ACTIVATION_FILE, SNAPSHOT_FILE].sort());
});

test('repeat enrollment and stale withdrawal preserve snapshot bytes and mtime', async () => {
  const root = managedRoot(snapshot([ENTRY]));
  const before = rememberFiles(root);

  assert.deepEqual(await applyLiveCatalogChange(root, ENROLL), { applied: true, changed: false, withdrawn: [] });
  assert.deepEqual(await applyLiveCatalogChange(root, { ...WITHDRAW, registrationIdentity: OTHER_IDENTITY }),
    { applied: true, changed: false });
  assert.deepEqual(fileState(root), before);
});

for (const [label, invalid, reason] of [
  ['invalid checksum', { ...snapshot([]), checksum: '0'.repeat(64) }, 'catalog checksum mismatch'],
  ['generation mismatch', { ...snapshot([]), generation: 'previous-cutover' }, 'catalog generation mismatch'],
]) {
  test(`${label} gives unknown coverage without writing`, async () => {
    const root = managedRoot(invalid);
    const before = rememberFiles(root);

    assert.deepEqual(await applyLiveCatalogChange(root, ENROLL), { applied: false, coverage: 'unknown', reason });
    assert.deepEqual(fileState(root), before);
  });
}

test('a missing managed snapshot gives unknown coverage without rebuilding', async () => {
  const root = makeTempTree('live-catalog-publish-missing-');
  writeJson(root, ACTIVATION_FILE, { mode: 'catalog', generation: GENERATION });
  const before = rememberFiles(root);

  assert.deepEqual(await applyLiveCatalogChange(root, ENROLL), {
    applied: false, coverage: 'unknown', reason: 'catalog snapshot is missing',
  });
  assert.deepEqual(fileState(root), before);
});

test('a bounded root-lock timeout leaves catalog files untouched', async () => {
  const root = managedRoot();
  const before = rememberFiles(root);
  let attempts = 0;
  const result = await applyLiveCatalogChange(root, ENROLL, {
    now: () => FIXED_TIME.getTime(),
    acquireLock: async ({ address, holder, waitMs, retryMs, queryHolder }) => {
      attempts += 1;
      assert.equal(address, kernelLockAddress('live-catalog', directoryDigest(root), process.platform));
      assert.equal(holder.requestedAt, FIXED_TIME.toISOString());
      assert.ok(Number.isFinite(waitMs) && waitMs > 0);
      assert.ok(retryMs > 0 && retryMs < waitMs);
      assert.equal(queryHolder, false);
      return { held: false };
    },
  });

  assert.equal(attempts, 1);
  assert.deepEqual(result, { applied: false, reason: 'Timed out waiting for live catalog root lock' });
  assert.deepEqual(fileState(root), before);
});

test('activation and snapshot published by the preceding lock holder are used', async () => {
  const root = managedRoot();
  const latest = { locator: 'demo/preceding', registrationIdentity: null };
  const generation = 'preceding-cutover';
  let releases = 0;

  assert.deepEqual(await applyLiveCatalogChange(root, ENROLL, {
    acquireLock: async () => {
      writeJson(root, SNAPSHOT_FILE, { ...snapshot([latest]), generation });
      writeJson(root, ACTIVATION_FILE, { mode: 'catalog', generation });
      return { held: true, release: async () => { releases += 1; } };
    },
  }), { applied: true, changed: true, withdrawn: [] });
  assert.equal(releases, 1);
  assert.deepEqual(readLiveCatalog(root), { coverage: 'candidates', generation, entries: [latest, ENTRY] });
});

test('conflicting enrollment throws, preserves the file and releases the root lock', async () => {
  const root = managedRoot(snapshot([ENTRY]));
  const before = rememberFiles(root);

  await assert.rejects(applyLiveCatalogChange(root, { ...ENROLL, registrationIdentity: OTHER_IDENTITY }), {
    message: `Cannot enroll ${ENTRY.locator} with identity ${OTHER_IDENTITY}. Stored identity is ${ENTRY.registrationIdentity}`,
  });
  assert.deepEqual(fileState(root), before);
  assert.deepEqual(await applyLiveCatalogChange(root, WITHDRAW), { applied: true, changed: true });
});

test('enrollment beyond the catalog ceiling throws without writing', async () => {
  const entries = Array.from({ length: MAX_ENTRIES }, (_, index) => ({ locator: `demo/run-${index}` }));
  const root = managedRoot(snapshot(entries));
  const before = rememberFiles(root);

  await assert.rejects(applyLiveCatalogChange(root, ENROLL), {
    message: `Catalog entry limit exceeded (maximum ${MAX_ENTRIES})`,
  });
  assert.deepEqual(fileState(root), before);
});

test('concurrent enrollments under the same kernel lock preserve both locators', async () => {
  const root = managedRoot();
  const other = { locator: 'another/second', registrationIdentity: OTHER_IDENTITY };
  const results = await Promise.all([
    applyLiveCatalogChange(root, ENROLL),
    applyLiveCatalogChange(root + path.sep + '.', { kind: 'enroll', ...other }),
  ]);

  assert.deepEqual(results, Array(2).fill({ applied: true, changed: true, withdrawn: [] }));
  const { coverage, generation, entries } = readLiveCatalog(root);
  assert.equal(coverage, 'candidates');
  assert.equal(generation, GENERATION);
  assert.equal(entries.length, 2);
  assert.deepEqual(new Set(entries), new Set([ENTRY, other]));
});
