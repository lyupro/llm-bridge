import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { acquireOccupancyStorageCore, qualifyOccupancyCreationSite } from '../src/home/lib/occupancy-acquisition-core.mjs';
import {
  buildOccupancyMarker, OCCUPANCY_EVIDENCE_FILE, OCCUPANCY_MARKER_FILE, occupancyRecordFile,
} from '../src/home/lib/occupancy-format.mjs';
import { applyOccupancyMutation } from '../src/home/lib/occupancy-mutation.mjs';
import { repairOccupancyAccount } from '../src/home/lib/occupancy-repair.mjs';
import { withOccupancySetLock } from '../src/home/lib/occupancy-set-lock.mjs';
import { readOccupancyStore } from '../src/home/lib/occupancy-store.mjs';
import { WINDOWS_ONLY, windowsRecord, withWindowsStore } from './occupancy-acquisition-fixtures.mjs';

const marker = buildOccupancyMarker({ treeKeys: [] });
const markerText = JSON.stringify(marker, null, 2);
const maintenance = async () => ({ ok: true });
const identityChanged = { ok: false, reason: 'storage-identity-changed' };

function foreignRecord([leaf, ...ancestors]) {
  return windowsRecord([{ ...leaf, ino: String(BigInt(leaf.ino) + 1n) }, ...ancestors]);
}

test('Windows repair inspects the creation site and the real directory before publishing the marker', WINDOWS_ONLY, (t) =>
  withWindowsStore(t, async ({ tree, root, options, counts, inspected, evidencePath }) => {
    let setHeld = false;
    let proofs = 0;
    const result = await repairOccupancyAccount({
      ...options,
      maintenance: async () => {
        assert.equal(setHeld, false);
        if (++proofs === 1) {
          await assert.rejects(fs.lstat(root), { code: 'ENOENT' });
        } else {
          await fs.access(evidencePath);
          assert.deepEqual(await fs.readdir(root), [OCCUPANCY_EVIDENCE_FILE]);
          assert.equal((await readOccupancyStore({ root })).status, 'empty');
        }
        return { ok: true };
      },
      probes: {
        probeWindowsStorage: (requested) => {
          assert.equal(setHeld, false);
          assert.equal(counts.lockAttempts, counts.inspections);
          return options.probes.probeWindowsStorage(requested);
        },
      },
      withSetLock: (run, lockOptions) => withOccupancySetLock(async () => {
        setHeld = true;
        try {
          return await run();
        } finally {
          setHeld = false;
        }
      }, lockOptions),
    });
    assert.deepEqual(result, { ok: true, action: 'created' });
    assert.equal(proofs, 2);
    assert.deepEqual(inspected, [tree, root]);
    assert.deepEqual(counts, { inspections: 2, lockAttempts: 1, publications: 1 });
    assert.deepEqual((await readOccupancyStore({ root })).marker, marker);
  }, { absent: true }));

test('Windows repair initializes an existing empty store with one inspection', WINDOWS_ONLY, (t) =>
  withWindowsStore(t, async ({ root, options, counts, inspected }) => {
    assert.deepEqual(await repairOccupancyAccount({ ...options, maintenance }), { ok: true, action: 'initialized' });
    assert.deepEqual(inspected, [root]);
    assert.deepEqual(counts, { inspections: 1, lockAttempts: 1, publications: 1 });
    assert.deepEqual((await readOccupancyStore({ root })).marker, marker);
  }));

test('D53 Windows repair propagates a restricted-language refusal without publishing', WINDOWS_ONLY, (t) =>
  withWindowsStore(t, async ({ root, options, counts }) => {
    const probe = t.mock.fn(async () => ({
      ok: false, reason: 'storage-unverified', detail: 'restricted-language-mode',
    }));
    const result = await repairOccupancyAccount({
      ...options, maintenance, probes: { probeWindowsStorage: probe },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'storage-unverified');
    assert.equal(result.evidence.detail, 'restricted-language-mode');
    assert.equal(probe.mock.callCount(), 1);
    assert.equal(counts.publications, 0);
    assert.deepEqual(await fs.readdir(root), []);
  }));

test('Windows repair with usable evidence preserves every store file and avoids inspection and locks', WINDOWS_ONLY, (t) =>
  withWindowsStore(t, async ({ root, chain, options, counts, evidencePath }) => {
    const markerPath = path.join(root, OCCUPANCY_MARKER_FILE);
    const files = [markerPath, evidencePath];
    await fs.writeFile(markerPath, markerText, 'utf8');
    await fs.writeFile(evidencePath, JSON.stringify(windowsRecord(chain), null, 2), 'utf8');
    const bytes = await Promise.all(files.map((file) => fs.readFile(file)));
    const stats = await Promise.all(files.map((file) => fs.stat(file, { bigint: true })));
    const proof = t.mock.fn(maintenance);

    assert.deepEqual(await repairOccupancyAccount({
      ...options, maintenance: proof, withSetLock: async () => assert.fail('requested a set lock'),
    }), { ok: true, action: 'none' });
    assert.equal(proof.mock.callCount(), 1);
    assert.deepEqual(counts, { inspections: 0, lockAttempts: 0, publications: 0 });
    assert.deepEqual((await fs.readdir(root)).sort(), [OCCUPANCY_EVIDENCE_FILE, OCCUPANCY_MARKER_FILE].sort());
    assert.deepEqual(await Promise.all(files.map((file) => fs.readFile(file))), bytes);
    const after = await Promise.all(files.map((file) => fs.stat(file, { bigint: true })));
    assert.deepEqual(after.map(({ ino, mtimeNs }) => [ino, mtimeNs]), stats.map(({ ino, mtimeNs }) => [ino, mtimeNs]));
  }));

test('Windows repair rebinds a consistent store that ordinary acquisition refuses', WINDOWS_ONLY, (t) =>
  withWindowsStore(t, async ({ root, chain, options, counts, evidencePath }) => {
    const markerPath = path.join(root, OCCUPANCY_MARKER_FILE);
    await fs.writeFile(markerPath, markerText, 'utf8');
    await fs.writeFile(evidencePath, JSON.stringify(foreignRecord(chain)), 'utf8');
    const proof = t.mock.fn(maintenance);

    assert.deepEqual(await acquireOccupancyStorageCore(options), identityChanged);
    assert.deepEqual(counts, { inspections: 0, lockAttempts: 0, publications: 0 });
    assert.deepEqual(await repairOccupancyAccount({ ...options, maintenance: proof }), { ok: true, action: 'rebound' });
    assert.equal(proof.mock.callCount(), 1);
    assert.equal((await acquireOccupancyStorageCore(options)).ok, true);
    assert.deepEqual(counts, { inspections: 1, lockAttempts: 1, publications: 1 });
    assert.equal(await fs.readFile(markerPath, 'utf8'), markerText);
  }));

test('Windows rebind still refuses a changed identity observed after evidence publication', WINDOWS_ONLY, (t) =>
  withWindowsStore(t, async ({ root, chain, options, counts, evidencePath }) => {
    await fs.writeFile(evidencePath, JSON.stringify(foreignRecord(chain)), 'utf8');
    const result = await acquireOccupancyStorageCore({
      ...options,
      allowRebind: true,
      lstat: async (entry, statOptions) => {
        const stats = await fs.lstat(entry, statOptions);
        if (entry === root && counts.publications > 0) stats.ino += 1n;
        return stats;
      },
    });
    assert.deepEqual(result, identityChanged);
    assert.deepEqual(counts, { inspections: 1, lockAttempts: 1, publications: 1 });
  }));

test('Windows repair refuses an inconsistent store before rebinding its foreign evidence', WINDOWS_ONLY, (t) =>
  withWindowsStore(t, async ({ root, chain, options, counts, evidencePath }) => {
    const markerPath = path.join(root, OCCUPANCY_MARKER_FILE);
    const foreign = Buffer.from(` ${JSON.stringify(foreignRecord(chain))}\n`, 'utf8');
    await fs.writeFile(markerPath, '{', 'utf8');
    await fs.writeFile(evidencePath, foreign);
    assert.deepEqual(await repairOccupancyAccount({
      ...options, maintenance, withSetLock: async () => assert.fail('requested a set lock'),
    }), {
      ok: false, reason: 'needs-repair', problems: [{ entry: OCCUPANCY_MARKER_FILE, reason: 'not-object' }],
    });
    assert.deepEqual(await fs.readFile(evidencePath), foreign);
    assert.equal(await fs.readFile(markerPath, 'utf8'), '{');
    assert.deepEqual(counts, { inspections: 0, lockAttempts: 0, publications: 0 });
  }));

test('Windows repair resumes after maintenance refusal leaves evidence without the marker', WINDOWS_ONLY, (t) =>
  withWindowsStore(t, async ({ root, options, counts, evidencePath }) => {
    const refusal = { ok: false, reason: 'writers-running' };
    let proofs = 0;
    assert.deepEqual(await repairOccupancyAccount({
      ...options, maintenance: async () => (++proofs === 1 ? { ok: true } : refusal),
    }), { ok: false, reason: 'occupancy-maintenance-unproven', detail: refusal });
    assert.equal(proofs, 2);
    assert.equal((await readOccupancyStore({ root })).status, 'empty');
    assert.deepEqual(await fs.readdir(root), [OCCUPANCY_EVIDENCE_FILE]);
    const evidence = await fs.readFile(evidencePath);
    assert.deepEqual(counts, { inspections: 1, lockAttempts: 1, publications: 1 });

    assert.deepEqual(await repairOccupancyAccount({ ...options, maintenance }), { ok: true, action: 'initialized' });
    assert.deepEqual(counts, { inspections: 1, lockAttempts: 1, publications: 1 });
    assert.deepEqual(await fs.readFile(evidencePath), evidence);
    assert.deepEqual((await readOccupancyStore({ root })).marker, marker);
  }));

test('Windows repair and creation-site qualification honor the closed gate before any storage access', WINDOWS_ONLY, (t) =>
  withWindowsStore(t, async ({ root, options, counts }) => {
    const readdir = t.mock.method(fs, 'readdir');
    const readFile = t.mock.method(fs, 'readFile');
    const lstat = t.mock.method(fs, 'lstat');
    const proof = t.mock.fn(maintenance);
    const closed = { ...options, windowsAdmissionOpen: false, lstat: fs.lstat };
    const refusal = { ok: false, reason: 'storage-unverified', evidence: { admission: 'windows-closed' } };
    assert.deepEqual(await repairOccupancyAccount({
      ...closed, maintenance: proof, withSetLock: async () => assert.fail('requested a set lock'),
    }), refusal);
    assert.deepEqual(await qualifyOccupancyCreationSite(closed), refusal);
    assert.equal(proof.mock.callCount(), 1);
    assert.equal(readdir.mock.callCount(), 0);
    assert.equal(readFile.mock.callCount(), 0);
    assert.equal(lstat.mock.callCount(), 0);
    assert.deepEqual(counts, { inspections: 0, lockAttempts: 0, publications: 0 });
    assert.deepEqual(await fs.readdir(root), []);
  }));

test('Windows creation-site qualifications cannot publish the marker, a tree record or evidence', WINDOWS_ONLY, (t) =>
  withWindowsStore(t, async ({ root, options, counts }) => {
    const files = [OCCUPANCY_MARKER_FILE, occupancyRecordFile('a'.repeat(64)), OCCUPANCY_EVIDENCE_FILE];
    const sites = [];
    for (const file of files) {
      const { ok, qualification } = await qualifyOccupancyCreationSite(options);
      assert.equal(ok, true);
      assert.deepEqual(qualification.files, [OCCUPANCY_EVIDENCE_FILE]);
      sites.push({ file, qualification });
    }
    assert.deepEqual(counts, { inspections: 3, lockAttempts: 0, publications: 0 });
    await fs.mkdir(root);
    for (const { file, qualification } of sites) {
      const result = await applyOccupancyMutation(qualification, () => ({
        ok: true, publications: [{ file, record: marker }],
      }), { root, platform: 'win32' });
      assert.deepEqual(result, file === OCCUPANCY_EVIDENCE_FILE
        ? { ...identityChanged, detail: 'chain-before-publication', published: [] }
        : { ok: false, reason: 'storage-unverified', detail: 'qualification-scope' });
    }
    assert.deepEqual(await fs.readdir(root), []);
  }, { absent: true }));

test('Windows creation-site qualification refuses a directory that appears during inspection', WINDOWS_ONLY, (t) =>
  withWindowsStore(t, async ({ root, options, counts }) => {
    const result = await qualifyOccupancyCreationSite({
      ...options,
      probes: {
        probeWindowsStorage: async (requested) => {
          const inspected = await options.probes.probeWindowsStorage(requested);
          await fs.mkdir(root);
          return inspected;
        },
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'storage-identity-changed');
    assert.equal(result.evidence.path, root);
    assert.deepEqual(counts, { inspections: 1, lockAttempts: 0, publications: 0 });
    assert.deepEqual(await fs.readdir(root), []);
  }, { absent: true }));
