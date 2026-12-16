/** Checks fail-closed admission and Unix acquisition with isolated OS observations. */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { acquireOccupancyStorage, repairAccountOccupancy } from '../src/home/lib/occupancy-acquisition.mjs';
import { acquireOccupancyStorageCore } from '../src/home/lib/occupancy-acquisition-core.mjs';
import { OCCUPANCY_EVIDENCE_FILE } from '../src/home/lib/occupancy-format.mjs';
import {
  BOOT_MS, FIXTURE_ACCOUNT, NOW_MS, ONE_DAY_MS, observeAcquisition, windowsRecord,
} from './occupancy-acquisition-fixtures.mjs';
import { makeTempTree, withTempTree } from './temp-tree.mjs';

const CLOSED = { ok: false, reason: 'storage-unverified', evidence: { admission: 'windows-closed' } };
const osError = (code) => Object.assign(new Error(code), { code });
const syntheticChain = [
  { path: 'C:\\acquisition-test\\store', dev: '2', ino: '30' },
  { path: 'C:\\acquisition-test', dev: '2', ino: '20' },
  { path: 'C:\\', dev: '2', ino: '10' },
];

async function withSyntheticWindowsStore(t, storedText, work) {
  const root = syntheticChain[0].path;
  return withTempTree('occupancy-acquisition-portable-', async (tree) => {
    const storedFile = path.join(tree, OCCUPANCY_EVIDENCE_FILE);
    if (storedText !== undefined) await fsp.writeFile(storedFile, storedText, 'utf8');

    const counts = observeAcquisition(t, root, 'win32');
    const evidenceRead = t.mock.method(fsp, 'readFile', async (file, ...args) => {
      assert.equal(file, path.win32.join(root, OCCUPANCY_EVIDENCE_FILE));
      return readFile(storedFile, ...args);
    });
    const options = {
      platform: 'win32', root, windowsAdmissionOpen: true,
      userInfo: () => FIXTURE_ACCOUNT, bootTime: () => BOOT_MS, wallNow: () => NOW_MS,
      lstat: t.mock.fn(async (entry) => {
        const row = syntheticChain.find(({ path: dir }) => entry === dir);
        assert.ok(row, `unexpected directory observation for ${entry}`);
        return { dev: BigInt(row.dev), ino: BigInt(row.ino), isDirectory: () => true, isSymbolicLink: () => false };
      }),
      probes: {
        probeWindowsStorage: async () => {
          counts.inspections += 1;
          throw new Error('unexpected inspection');
        },
      },
    };
    return work(options, counts, evidenceRead.mock);
  });
}

const readFile = fsp.readFile;

for (const [label, text] of [
  ['valid', JSON.stringify(windowsRecord(syntheticChain))],
  ['expired', JSON.stringify(windowsRecord(syntheticChain, { issuedAtMs: NOW_MS - ONE_DAY_MS - 1 }))],
  ['malformed', '{'],
  ['absent', undefined],
]) {
  test(`D51 closed gate never observes a store with ${label} evidence`, (t) =>
    withSyntheticWindowsStore(t, text, async (options, counts, evidenceRead) => {
      assert.deepEqual(await acquireOccupancyStorageCore({ ...options, windowsAdmissionOpen: false }), CLOSED);
      assert.equal(options.lstat.mock.callCount(), 0);
      assert.equal(evidenceRead.callCount(), 0);
      assert.deepEqual(counts, { inspections: 0, lockAttempts: 0, publications: 0 });
    }));
}

test('D51 shipped entry ignores caller overrides and uses its own platform and account', async (t) => {
  const home = makeTempTree('acquisition-test-home-');
  const account = t.mock.method(os, 'userInfo', () => ({ ...FIXTURE_ACCOUNT, homedir: home }));
  const lstat = t.mock.method(fsp, 'lstat', async () => { throw osError('EACCES'); });
  const read = t.mock.method(fsp, 'readFile', async () => { throw new Error('unexpected evidence read'); });
  const overrides = new Proxy({}, { get: () => { throw new Error('shipped entry used a caller override'); } });
  const result = await acquireOccupancyStorage(overrides);
  assert.equal(acquireOccupancyStorage.length, 0);
  assert.equal(account.mock.callCount(), 1);
  assert.equal(read.mock.callCount(), 0);
  if (process.platform === 'win32') {
    assert.deepEqual(result, CLOSED);
    assert.equal(lstat.mock.callCount(), 0);
  } else {
    assert.equal(result.reason, 'storage-unverified');
    const [leaf] = lstat.mock.calls[0].arguments;
    assert.ok(leaf.startsWith(home + path.sep));
  }
});

test('D51 shipped repair accepts only maintenance and uses the same Windows gate', (t) =>
  withTempTree('occupancy-shipped-repair-', async (home) => {
    const account = t.mock.method(os, 'userInfo', () => ({ ...FIXTURE_ACCOUNT, homedir: home }));
    const read = t.mock.method(fsp, 'readdir', async () => { throw osError('EACCES'); });
    const maintenance = t.mock.fn(async () => ({ ok: true }));
    const overrides = new Proxy({ maintenance }, {
      get(target, key) {
        assert.equal(key, 'maintenance');
        return target[key];
      },
      ownKeys() { assert.fail('shipped repair copied caller options'); },
    });
    const result = await repairAccountOccupancy(overrides);
    assert.equal(maintenance.mock.callCount(), 1);
    assert.equal(account.mock.callCount(), 1);
    if (process.platform === 'win32') {
      assert.deepEqual(result, CLOSED);
      assert.equal(read.mock.callCount(), 0);
    } else {
      assert.equal(read.mock.callCount(), 1);
      const [root] = read.mock.calls[0].arguments;
      assert.ok(root.startsWith(home + path.sep));
      assert.deepEqual(result, { ok: false, reason: 'needs-repair', problems: [{ entry: root, reason: 'unreadable' }] });
    }
  }));

test('D51 core requires an explicit platform and Windows gate before observing storage', async (t) => {
  const lstat = t.mock.fn(async () => { throw new Error('unexpected directory read'); });
  const root = syntheticChain[0].path;
  await assert.rejects(acquireOccupancyStorageCore({ root, lstat, windowsAdmissionOpen: false }), /explicit occupancy platform/);
  await assert.rejects(acquireOccupancyStorageCore({ root, lstat, platform: 'win32' }), /explicit Windows admission gate/);
  assert.equal(lstat.mock.callCount(), 0);
});

test('D51 absent store leaf requires account repair before evidence, probes or locking', (t) =>
  withSyntheticWindowsStore(t, undefined, async (options, counts, evidenceRead) => {
    const original = options.lstat;
    const lstat = async (entry) => {
      if (entry === options.root) throw osError('ENOENT');
      return original(entry);
    };
    assert.deepEqual(await acquireOccupancyStorageCore({ ...options, lstat }), {
      ok: false, reason: 'needs-account-repair',
    });
    assert.equal(evidenceRead.callCount(), 0);
    assert.deepEqual(counts, { inspections: 0, lockAttempts: 0, publications: 0 });
  }));

for (const [label, age] of [['fresh', 0], ['expired', ONE_DAY_MS + 1]]) {
  test(`D51 refuses a changed storage identity with ${label} evidence`, (t) => {
    const replaced = [{ ...syntheticChain[0], ino: '99' }, ...syntheticChain.slice(1)];
    const text = JSON.stringify(windowsRecord(replaced, { issuedAtMs: NOW_MS - age }));
    return withSyntheticWindowsStore(t, text, async (options, counts, evidenceRead) => {
      assert.deepEqual(await acquireOccupancyStorageCore(options), { ok: false, reason: 'storage-identity-changed' });
      assert.equal(evidenceRead.callCount(), 1);
      assert.deepEqual(counts, { inspections: 0, lockAttempts: 0, publications: 0 });
    });
  });
}

for (const [filesystem, reason] of [['ext4', null], ['nfs', 'storage-remote']]) {
  test(`D51 Linux uses fresh inspection for ${filesystem}`, async (t) => {
    const root = '/acquisition-test/store';
    const counts = observeAcquisition(t, root, 'linux');
    const reads = t.mock.method(fsp, 'readFile', async () => { throw new Error('unexpected evidence read'); });
    const directoryStat = { dev: 2n, ino: 1n, uid: 1000n, isDirectory: () => true, isSymbolicLink: () => false };
    directoryStat['mode'] = 0o700n;
    const mountInfo = async (file) => {
      assert.equal(file, '/proc/self/mountinfo');
      counts.inspections += 1;
      return `1 0 0:2 / / rw - ${filesystem} fixture rw\n`;
    };
    const result = await acquireOccupancyStorageCore({
      root, platform: 'linux', windowsAdmissionOpen: false, monotonicNow: () => 123,
      lstat: async () => directoryStat,
      probes: { getuid: () => 1000, stat: async () => directoryStat, readFile: mountInfo },
    });
    if (reason) {
      assert.equal(result.ok, false);
      assert.equal(result.reason, reason);
    } else {
      assert.equal(result.ok, true);
      assert.equal(result.qualification.root, root);
      assert.equal(result.qualification.startedAt, 123);
    }
    assert.equal(reads.mock.callCount(), 0);
    assert.deepEqual(counts, { inspections: 1, lockAttempts: 0, publications: 0 });
  });
}
