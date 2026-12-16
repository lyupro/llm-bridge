import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { acquireOccupancyStorageCore } from '../src/home/lib/occupancy-acquisition-core.mjs';
import { enrollOccupancyTree, updateOccupancyRecord } from '../src/home/lib/occupancy-enrollment.mjs';
import {
  buildOccupancyMarker,
  OCCUPANCY_FORMAT_VERSION,
  OCCUPANCY_MARKER_FILE,
  occupancyRecordFile,
} from '../src/home/lib/occupancy-format.mjs';
import { readOccupancyStore } from '../src/home/lib/occupancy-store.mjs';
import { createOccupancyWriter } from '../src/home/lib/occupancy-writer.mjs';
import { withTempTree } from './temp-tree.mjs';

const treeKey = 'a'.repeat(64);
const otherKey = 'b'.repeat(64);
const recordFile = occupancyRecordFile(treeKey);
const since = '2026-12-11T12:00:00.000Z';
const idle = { format: 'llm-bridge-occupancy-record', version: OCCUPANCY_FORMAT_VERSION, treeKey, state: 'idle', since };
const pending = { ...idle, state: 'pending', runDir: 'run', runId: 'run-1', token: 'token', launcher: { pid: 1, startedAt: 0 } };

async function linuxStats(file) {
  const stats = await fs.lstat(file, { bigint: true });
  return {
    dev: Number(stats.dev), ino: stats.ino, uid: 1000, mode: 0o40700,
    isDirectory: stats.isDirectory.bind(stats),
    isSymbolicLink: stats.isSymbolicLink.bind(stats),
  };
}

async function withQualifiedRoot(root, work) {
  await fs.mkdir(root);
  const { dev } = await fs.lstat(root, { bigint: true });
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
  const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
  const platform = 'linux';
  const now = () => 0;
  const qualify = async () => {
    const result = await acquireOccupancyStorageCore({
      root, platform, windowsAdmissionOpen: false, monotonicNow: now,
      lstat: linuxStats,
      probes: {
        stat: linuxStats,
        readFile: async () => `31 20 ${major}:${minor} / / rw,relatime - ext4 disk rw\n`,
        getuid: () => 1000,
      },
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.qualification;
  };
  const options = { root, platform, now, withSetLock: async (run) => ({ held: true, value: await run() }) };
  const markerFile = path.join(root, OCCUPANCY_MARKER_FILE);
  const writeMarker = (treeKeys) => fs.writeFile(markerFile, ` ${JSON.stringify(buildOccupancyMarker({ treeKeys }))}\n`, 'utf8');
  return work({ root, qualify, options, markerFile, writeMarker });
}

function enrollmentFixture(work) {
  return withTempTree('occupancy-enrollment-', async (tree) => {
    const temporaryRoot = await fs.realpath(tree);
    if (process.platform !== 'win32') return withQualifiedRoot(path.join(temporaryRoot, 'store'), work);

    // D45 closes Windows admission, so present the real temporary drive as a POSIX root for the injected probe.
    assert.match(temporaryRoot, /^[a-z]:\\/i);
    const root = path.posix.join(temporaryRoot.slice(2).replaceAll('\\', '/'), 'store');
    const cwd = process.cwd();
    if (path.parse(temporaryRoot).root.toLowerCase() === path.parse(cwd).root.toLowerCase()) {
      return withQualifiedRoot(root, work);
    }
    process.chdir(temporaryRoot);
    try {
      return await withQualifiedRoot(root, work);
    } finally {
      process.chdir(cwd);
    }
  });
}

test('enrolls the first tree from an empty-set marker and includes both keys after the second enrollment', () => enrollmentFixture(async ({ root, qualify, options, writeMarker }) => {
  await writeMarker([]);
  assert.deepEqual(await enrollOccupancyTree(await qualify(), treeKey, { ...options, since }), {
    ok: true, published: [OCCUPANCY_MARKER_FILE, recordFile],
  });
  const first = await readOccupancyStore({ root });
  assert.equal(first.status, 'consistent');
  assert.deepEqual(first.marker, buildOccupancyMarker({ treeKeys: [treeKey] }));
  assert.deepEqual(first.records.get(treeKey), idle);

  assert.deepEqual(await enrollOccupancyTree(await qualify(), otherKey, options), {
    ok: true, published: [OCCUPANCY_MARKER_FILE, occupancyRecordFile(otherKey)],
  });
  const second = await readOccupancyStore({ root });
  assert.equal(second.status, 'consistent');
  assert.deepEqual(second.marker, buildOccupancyMarker({ treeKeys: [treeKey, otherKey] }));
  assert.deepEqual(second.records.get(treeKey), idle);
  const { since: defaultSince } = second.records.get(otherKey);
  assert.deepEqual(second.records.get(otherKey), { ...idle, treeKey: otherKey, since: defaultSince });
  assert.equal(defaultSince, new Date(defaultSince).toISOString());
}));

test('returns enrolled without publishing or replacing an existing pending record', () => enrollmentFixture(async ({ root, qualify, options, markerFile, writeMarker }) => {
  await writeMarker([treeKey]);
  const recordPath = path.join(root, recordFile);
  const recordBytes = ` ${JSON.stringify(pending)}\n`;
  await fs.writeFile(recordPath, recordBytes, 'utf8');
  const markerBytes = await fs.readFile(markerFile);

  assert.deepEqual(await enrollOccupancyTree(await qualify(), treeKey, {
    ...options,
    writer: { openSync: () => assert.fail('attempted to publish') },
  }), { ok: true, published: [], verdict: 'enrolled' });
  assert.deepEqual(await fs.readFile(markerFile), markerBytes);
  assert.equal(await fs.readFile(recordPath, 'utf8'), recordBytes);
}));

test('refuses enrollment when the root is empty or absent', () => enrollmentFixture(async ({ root, qualify, options }) => {
  assert.deepEqual(await enrollOccupancyTree(await qualify(), treeKey, options), {
    ok: false, reason: 'needs-account-repair',
  });
  assert.deepEqual(await fs.readdir(root), []);

  const qualification = await qualify();
  await fs.rmdir(root);
  assert.deepEqual(await enrollOccupancyTree(qualification, treeKey, options), {
    ok: false, reason: 'needs-account-repair',
  });
  await assert.rejects(fs.lstat(root), { code: 'ENOENT' });
}));

test('refuses enrollment into an inconsistent store and preserves its marker', () => enrollmentFixture(async ({ root, qualify, options, markerFile, writeMarker }) => {
  await writeMarker([treeKey]);
  const markerBytes = await fs.readFile(markerFile);
  assert.deepEqual(await enrollOccupancyTree(await qualify(), otherKey, options), {
    ok: false, reason: 'needs-repair', problems: [{ entry: OCCUPANCY_MARKER_FILE, reason: 'set-mismatch' }],
  });
  assert.deepEqual(await fs.readFile(markerFile), markerBytes);
  assert.deepEqual(await fs.readdir(root), [OCCUPANCY_MARKER_FILE]);
}));

test('validates the idle record before publishing the new marker', () => enrollmentFixture(async ({ root, qualify, options, markerFile, writeMarker }) => {
  await writeMarker([]);
  const markerBytes = await fs.readFile(markerFile);
  await assert.rejects(enrollOccupancyTree(await qualify(), treeKey, { ...options, since: 'invalid' }), TypeError);
  assert.deepEqual(await fs.readFile(markerFile), markerBytes);
  assert.deepEqual(await fs.readdir(root), [OCCUPANCY_MARKER_FILE]);
}));

test('leaves the published marker in place after record publication fails and blocks following writers', () => enrollmentFixture(async ({ root, qualify, options, writeMarker }) => {
  await writeMarker([]);
  const writer = createOccupancyWriter({ root });
  const result = await enrollOccupancyTree(await qualify(), treeKey, {
    ...options, since,
    writer: {
      ...writer,
      renameSync(id, temporary, target) {
        if (path.basename(target) === recordFile) throw new Error('injected record rename failure');
        writer.renameSync(id, temporary, target);
      },
    },
  });
  assert.deepEqual(result, {
    ok: false, reason: 'storage-identity-changed', detail: 'publication', published: [OCCUPANCY_MARKER_FILE],
  });
  const store = await readOccupancyStore({ root });
  assert.equal(store.status, 'inconsistent');
  assert.deepEqual(store.marker, buildOccupancyMarker({ treeKeys: [treeKey] }));
  assert.equal(store.records.size, 0);
  const refusal = { ok: false, reason: 'needs-repair', problems: store.problems };
  assert.deepEqual(await enrollOccupancyTree(await qualify(), otherKey, options), refusal);
  assert.deepEqual(await updateOccupancyRecord(await qualify(), treeKey, pending, options), refusal);
  assert.deepEqual(await readOccupancyStore({ root }), store);
}));

test('updates the existing record and preserves the exact marker bytes', () => enrollmentFixture(async ({ root, qualify, options, markerFile, writeMarker }) => {
  await writeMarker([treeKey]);
  await fs.writeFile(path.join(root, recordFile), JSON.stringify(idle), 'utf8');
  const markerBytes = await fs.readFile(markerFile);

  assert.deepEqual(await updateOccupancyRecord(await qualify(), treeKey, pending, options), {
    ok: true, published: [recordFile],
  });
  const store = await readOccupancyStore({ root });
  assert.equal(store.status, 'consistent');
  assert.deepEqual(store.records.get(treeKey), pending);
  assert.deepEqual(await fs.readFile(markerFile), markerBytes);
}));

test('rejects a record update when the final set reread finds a changed marker', () => enrollmentFixture(async ({ root, qualify, options, markerFile, writeMarker }) => {
  await writeMarker([treeKey]);
  await fs.writeFile(path.join(root, recordFile), JSON.stringify(idle), 'utf8');
  const writer = createOccupancyWriter({ root });

  assert.deepEqual(await updateOccupancyRecord(await qualify(), treeKey, pending, {
    ...options,
    writer: {
      ...writer,
      renameSync(id, temporary, target) {
        writer.renameSync(id, temporary, target);
        writeFileSync(markerFile, JSON.stringify(buildOccupancyMarker({ treeKeys: [] })), 'utf8');
      },
    },
  }), {
    ok: false, reason: 'storage-identity-changed', detail: 'set-verification', published: [recordFile],
  });
  const store = await readOccupancyStore({ root });
  assert.equal(store.status, 'inconsistent');
  assert.deepEqual(store.records.get(treeKey), pending);
}));

test('refuses to update a missing record in a consistent store', () => enrollmentFixture(async ({ root, qualify, options, markerFile, writeMarker }) => {
  await writeMarker([]);
  const markerBytes = await fs.readFile(markerFile);
  assert.deepEqual(await updateOccupancyRecord(await qualify(), treeKey, pending, options), {
    ok: false, reason: 'occupancy-record-missing',
  });
  assert.deepEqual(await fs.readFile(markerFile), markerBytes);
  assert.deepEqual(await fs.readdir(root), [OCCUPANCY_MARKER_FILE]);
}));

test('rejects an invalid update record before locking or writing', () => enrollmentFixture(async ({ root, qualify, options, markerFile, writeMarker }) => {
  await writeMarker([treeKey]);
  const recordPath = path.join(root, recordFile);
  const recordBytes = JSON.stringify(idle);
  await fs.writeFile(recordPath, recordBytes, 'utf8');
  const markerBytes = await fs.readFile(markerFile);

  let lockRequested = false;
  await assert.rejects(updateOccupancyRecord(await qualify(), treeKey, { ...pending, treeKey: otherKey }, {
    ...options,
    withSetLock() { lockRequested = true; },
  }), TypeError);
  assert.equal(lockRequested, false);
  assert.deepEqual(await fs.readFile(markerFile), markerBytes);
  assert.equal(await fs.readFile(recordPath, 'utf8'), recordBytes);
}));
