import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  buildOccupancyMarker,
  OCCUPANCY_FORMAT_VERSION,
  OCCUPANCY_MARKER_FILE,
  occupancyRecordFile,
} from '../src/home/lib/occupancy-format.mjs';
import { repairOccupancyAccount } from '../src/home/lib/occupancy-repair.mjs';
import { readOccupancyStore } from '../src/home/lib/occupancy-store.mjs';
import { withTempTree } from './temp-tree.mjs';

const treeKey = 'a'.repeat(64);
const idle = {
  format: 'llm-bridge-occupancy-record', version: OCCUPANCY_FORMAT_VERSION,
  treeKey, state: 'idle', since: '2026-12-11T12:00:00.000Z',
};

async function linuxStats(file) {
  const stats = await fs.lstat(file, { bigint: true });
  return {
    dev: Number(stats.dev), ino: stats.ino, uid: 1000, ['mode']: 0o40700,
    isDirectory: stats.isDirectory.bind(stats),
    isSymbolicLink: stats.isSymbolicLink.bind(stats),
  };
}

async function withRepairRoot(root, work) {
  const { dev } = await fs.lstat(path.dirname(root), { bigint: true });
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
  const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
  const options = {
    root,
    platform: 'linux',
    windowsAdmissionOpen: false,
    now: () => 0,
    maintenance: async () => ({ ok: true }),
    withSetLock: async (run) => ({ held: true, value: await run() }),
    probes: {
      lstat: linuxStats,
      stat: linuxStats,
      readFile: async () => `31 20 ${major}:${minor} / / rw,relatime - ext4 disk rw\n`,
      getuid: () => 1000,
    },
  };
  const markerFile = path.join(root, OCCUPANCY_MARKER_FILE);
  const recordFile = path.join(root, occupancyRecordFile(treeKey));
  return work({ root, options, markerFile, recordFile });
}

function repairFixture(work) {
  return withTempTree('occupancy-repair-', async (tree) => {
    const temporaryRoot = await fs.realpath(tree);
    if (process.platform !== 'win32') return withRepairRoot(path.join(temporaryRoot, 'store'), work);

    // D45 closes Windows admission, so present the temporary drive as a POSIX root for the injected probe.
    assert.match(temporaryRoot, /^[a-z]:\\/i);
    const root = path.posix.join(temporaryRoot.slice(2).replaceAll('\\', '/'), 'store');
    const cwd = process.cwd();
    if (path.parse(temporaryRoot).root.toLowerCase() === path.parse(cwd).root.toLowerCase()) {
      return withRepairRoot(root, work);
    }
    process.chdir(temporaryRoot);
    try {
      return await withRepairRoot(root, work);
    } finally {
      process.chdir(cwd);
    }
  });
}

async function assertEmptyMarkedStore(root) {
  const store = await readOccupancyStore({ root });
  assert.equal(store.status, 'consistent');
  assert.deepEqual(store.marker, buildOccupancyMarker({ treeKeys: [] }));
  assert.equal(store.records.size, 0);
  assert.deepEqual(await fs.readdir(root), [OCCUPANCY_MARKER_FILE]);
}

test('repair requires an injected maintenance function', () => repairFixture(async ({ root, options }) => {
  await assert.rejects(repairOccupancyAccount(), /maintenance must be a function/);
  await assert.rejects(repairOccupancyAccount({ ...options, maintenance: undefined }), TypeError);
  await assert.rejects(repairOccupancyAccount({ ...options, maintenance: { ok: true } }), TypeError);
  await assert.rejects(fs.lstat(root), { code: 'ENOENT' });
}));

test('repair requires an explicit root, platform and Windows gate after maintenance proof', () => repairFixture(async ({ root, options }) => {
  await assert.rejects(repairOccupancyAccount({ ...options, root: undefined }), /explicit occupancy root/);
  await assert.rejects(repairOccupancyAccount({ ...options, platform: undefined }), /explicit occupancy platform/);
  await assert.rejects(repairOccupancyAccount({ ...options, windowsAdmissionOpen: undefined }), /explicit Windows admission gate/);
  await assert.rejects(fs.lstat(root), { code: 'ENOENT' });
}));

test('first maintenance refusal precedes storage qualification and creates nothing', () => repairFixture(async ({ root, options }) => {
  const refusal = { ok: false, reason: 'writers-running' };
  const result = await repairOccupancyAccount({
    ...options,
    maintenance: async () => refusal,
    probes: { lstat: async () => assert.fail('qualified storage without maintenance') },
    withSetLock: async () => assert.fail('acquired set lock without maintenance'),
  });
  assert.deepEqual(result, { ok: false, reason: 'occupancy-maintenance-unproven', detail: refusal });
  await assert.rejects(fs.lstat(root), { code: 'ENOENT' });
}));

test('second maintenance refusal leaves an existing empty directory untouched', () => repairFixture(async ({ root, options }) => {
  await fs.mkdir(root);
  const before = await fs.stat(root);
  let checks = 0;
  const result = await repairOccupancyAccount({
    ...options, maintenance: async () => ({ ok: ++checks === 1 }),
  });
  assert.deepEqual(result, { ok: false, reason: 'occupancy-maintenance-unproven', detail: { ok: false } });
  assert.equal(checks, 2);
  assert.deepEqual(await fs.readdir(root), []);
  const after = await fs.stat(root);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeMs, before.mtimeMs);
}));

test('second maintenance refusal keeps a newly made directory unmarked', () => repairFixture(async ({ root, options }) => {
  let checks = 0;
  const result = await repairOccupancyAccount({
    ...options, maintenance: async () => (++checks === 1 ? { ok: true } : undefined),
  });
  assert.deepEqual(result, { ok: false, reason: 'occupancy-maintenance-unproven', detail: undefined });
  assert.equal(checks, 2);
  assert.deepEqual(await fs.readdir(root), []);
  assert.equal((await readOccupancyStore({ root })).status, 'empty');
}));

test('repair creates a missing directory, qualifies it outside the lock and publishes the empty marker', () => repairFixture(async ({ root, options }) => {
  const events = [];
  let held = false;
  let locks = 0;
  const result = await repairOccupancyAccount({
    ...options,
    maintenance: async () => {
      assert.equal(held, false);
      events.push('maintenance');
      if (locks === 0) await assert.rejects(fs.lstat(root), { code: 'ENOENT' });
      else assert.deepEqual(await fs.readdir(root), []);
      return { ok: true };
    },
    probes: {
      ...options.probes,
      lstat: async (file) => {
        assert.equal(held, false);
        return linuxStats(file);
      },
    },
    withSetLock: async (run, lockOptions) => {
      assert.deepEqual(lockOptions, { root, platform: 'linux' });
      assert.equal(held, false);
      locks++;
      events.push('acquire');
      held = true;
      try {
        return { held: true, value: await run() };
      } finally {
        held = false;
        events.push('release');
      }
    },
  });
  assert.deepEqual(result, { ok: true, action: 'created' });
  assert.deepEqual(events, ['maintenance', 'acquire', 'release', 'maintenance', 'acquire', 'release']);
  await assertEmptyMarkedStore(root);
}));

test('repair initializes an empty directory without creating it again', () => repairFixture(async ({ root, options }) => {
  await fs.mkdir(root);
  const before = await fs.stat(root);
  assert.deepEqual(await repairOccupancyAccount(options), { ok: true, action: 'initialized' });
  await assertEmptyMarkedStore(root);
  assert.equal((await fs.stat(root)).ino, before.ino);
}));

test('repair is a byte-preserving no-op for a healthy store with records', () => repairFixture(async ({ root, options, markerFile, recordFile }) => {
  await fs.mkdir(root);
  const marker = Buffer.from(` ${JSON.stringify(buildOccupancyMarker({ treeKeys: [treeKey] }))}\n`, 'utf8');
  const record = Buffer.from(JSON.stringify(idle, null, 2), 'utf8');
  await fs.writeFile(markerFile, marker);
  await fs.writeFile(recordFile, record);

  assert.deepEqual(await repairOccupancyAccount(options), { ok: true, action: 'none' });
  assert.deepEqual(await fs.readFile(markerFile), marker);
  assert.deepEqual(await fs.readFile(recordFile), record);
}));

for (const reason of ['set-mismatch', 'not-object']) {
  test(`repair preserves inconsistent evidence for ${reason}`, () => repairFixture(async ({ root, options, markerFile, recordFile }) => {
    await fs.mkdir(root);
    const treeKeys = reason === 'set-mismatch' ? ['b'.repeat(64)] : [treeKey];
    const marker = Buffer.from(JSON.stringify(buildOccupancyMarker({ treeKeys })), 'utf8');
    const record = Buffer.from(reason === 'set-mismatch' ? JSON.stringify(idle) : '{', 'utf8');
    await fs.writeFile(markerFile, marker);
    await fs.writeFile(recordFile, record);
    const entries = await fs.readdir(root);
    const entry = reason === 'set-mismatch' ? OCCUPANCY_MARKER_FILE : occupancyRecordFile(treeKey);

    assert.deepEqual(await repairOccupancyAccount(options), {
      ok: false, reason: 'needs-repair', problems: [{ entry, reason }],
    });
    assert.deepEqual(await fs.readdir(root), entries);
    assert.deepEqual(await fs.readFile(markerFile), marker);
    assert.deepEqual(await fs.readFile(recordFile), record);
  }));
}

test('busy set lock prevents creating the directory', () => repairFixture(async ({ root, options }) => {
  const refusal = { held: false, reason: 'occupancy-set-lock-busy' };
  assert.deepEqual(await repairOccupancyAccount({ ...options, withSetLock: async () => refusal }), refusal);
  await assert.rejects(fs.lstat(root), { code: 'ENOENT' });
}));

test('changed ancestor identity prevents creating the directory', () => repairFixture(async ({ root, options }) => {
  const result = await repairOccupancyAccount({
    ...options,
    lstat: async (file, statOptions) => {
      const stats = await fs.lstat(file, statOptions);
      if (file === path.posix.dirname(root)) stats.ino += 1n;
      return stats;
    },
  });
  assert.deepEqual(result, { ok: false, reason: 'storage-identity-changed', detail: 'chain-before-creation' });
  await assert.rejects(fs.lstat(root), { code: 'ENOENT' });
}));

test('stale qualification prevents creating the directory after a lock wait', () => repairFixture(async ({ root, options }) => {
  let time = 0;
  const result = await repairOccupancyAccount({
    ...options,
    now: () => time,
    withSetLock: async (run) => {
      time = 15_001;
      return options.withSetLock(run);
    },
  });
  assert.deepEqual(result, {
    ok: false, reason: 'storage-unverified', detail: 'qualification-stale', ageMs: 15_001,
  });
  await assert.rejects(fs.lstat(root), { code: 'ENOENT' });
}));

test('repair refuses to publish when requalification only finds the ancestor', () => repairFixture(async ({ root, options }) => {
  await fs.mkdir(root);
  let removed = false;
  const result = await repairOccupancyAccount({
    ...options,
    probes: {
      ...options.probes,
      lstat: async (file) => {
        if (!removed && file === root) {
          await fs.rmdir(root);
          removed = true;
        }
        return linuxStats(file);
      },
    },
    withSetLock: async () => assert.fail('requested a set lock without a real directory qualification'),
  });
  assert.deepEqual(result, { ok: false, reason: 'storage-identity-changed', detail: 'directory-before-publication' });
  await assert.rejects(fs.lstat(root), { code: 'ENOENT' });
}));

test('repair preserves an empty marker that appears before it takes the publication lock', () => repairFixture(async ({ root, options, markerFile }) => {
  await fs.mkdir(root);
  const marker = Buffer.from(` ${JSON.stringify(buildOccupancyMarker({ treeKeys: [] }))}\n`, 'utf8');
  let locks = 0;
  const result = await repairOccupancyAccount({
    ...options,
    withSetLock: async (run) => {
      locks++;
      await fs.writeFile(markerFile, marker);
      return options.withSetLock(run);
    },
  });
  assert.deepEqual(result, { ok: true, action: 'none' });
  assert.equal(locks, 1);
  assert.deepEqual(await fs.readFile(markerFile), marker);
  await assertEmptyMarkedStore(root);
}));

test('repair refuses to publish if records appear before it takes the publication lock', () => repairFixture(async ({ root, options, markerFile, recordFile }) => {
  await fs.mkdir(root);
  const marker = Buffer.from(` ${JSON.stringify(buildOccupancyMarker({ treeKeys: [treeKey] }))}\n`, 'utf8');
  const record = Buffer.from(JSON.stringify(idle, null, 2), 'utf8');
  let locks = 0;
  const result = await repairOccupancyAccount({
    ...options,
    withSetLock: async (run) => {
      locks++;
      await fs.writeFile(markerFile, marker);
      await fs.writeFile(recordFile, record);
      return options.withSetLock(run);
    },
  });
  assert.deepEqual(result, { ok: false, reason: 'storage-identity-changed', detail: 'store-before-publication' });
  assert.equal(locks, 1);
  assert.deepEqual(await fs.readFile(markerFile), marker);
  assert.deepEqual(await fs.readFile(recordFile), record);
}));
