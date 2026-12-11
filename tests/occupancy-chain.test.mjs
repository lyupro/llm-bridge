import assert from 'node:assert/strict';
import { test } from 'node:test';
import { occupancyChainSnapshot, sameOccupancyChain } from '../src/home/lib/occupancy-chain.mjs';

const WINDOWS = { platform: 'win32' };
const LINUX = { platform: 'linux' };
const WINDOWS_DIRECTORY = "C:\\Users\\O'Neil [é]\\occupancy";
const LINUX_DIRECTORY = '/home/Account/occupancy';
const LINUX_UNVERIFIED = { ok: false, reason: 'storage-unverified' };
const REDIRECTED = { ok: false, reason: 'storage-redirected' };

function stats(ino = 9_007_199_254_740_993n, symlink = false) {
  return { dev: 1_096_752_739n, ino, isDirectory: () => !symlink, isSymbolicLink: () => symlink };
}

test('snapshots bigint identities through the drive root and skips only missing leading components', async () => {
  const seen = [];
  const leafStats = stats();
  const result = await occupancyChainSnapshot(WINDOWS_DIRECTORY, {
    ...WINDOWS,
    lstat: async (entry, options) => {
      assert.deepEqual(options, { bigint: true });
      seen.push(entry);
      if (entry === WINDOWS_DIRECTORY) throw Object.assign(new Error('missing store'), { code: 'ENOENT' });
      return leafStats;
    },
  });
  assert.deepEqual(seen, [WINDOWS_DIRECTORY, "C:\\Users\\O'Neil [é]", 'C:\\Users', 'C:\\']);
  assert.deepEqual(result, {
    ok: true,
    chain: seen.slice(1).map((path) => ({ path, dev: '1096752739', ino: '9007199254740993' })),
    leafStats,
  });
  assert.equal(result.leafStats, leafStats);
});

test('refuses an ancestor link or junction reported by lstat', async () => {
  const lstat = async (entry) => stats(1n, entry === 'C:\\Users');
  assert.deepEqual(await occupancyChainSnapshot(WINDOWS_DIRECTORY, { ...WINDOWS, lstat }), REDIRECTED);
});

test('refuses a missing component above an existing Windows leaf', async () => {
  const lstat = async (entry) => {
    if (entry === 'C:\\Users') throw Object.assign(new Error('missing ancestor'), { code: 'ENOENT' });
    return stats();
  };
  assert.deepEqual(await occupancyChainSnapshot(WINDOWS_DIRECTORY, { ...WINDOWS, lstat }), {
    ok: false, reason: 'storage-unverified', detail: 'lstat',
  });
});

test('refuses incomplete Windows snapshots when lstat cannot supply a directory identity', async () => {
  for (const badStats of [undefined, { ...stats(), isDirectory: () => false }, { ...stats(), ino: 1 }]) {
    const lstat = async (entry) => entry === 'C:\\Users' ? badStats : stats();
    assert.deepEqual(await occupancyChainSnapshot(WINDOWS_DIRECTORY, { ...WINDOWS, lstat }), {
      ok: false, reason: 'storage-unverified', detail: 'lstat',
    });
  }
});

test('refuses parent traversal, UNC and drive-relative paths before lstat', async (t) => {
  const lstat = t.mock.fn();
  for (const directory of ['C:\\users\\..\\occupancy', '\\\\server\\share\\occupancy', 'C:occupancy']) {
    assert.deepEqual(await occupancyChainSnapshot(directory, { ...WINDOWS, lstat }), {
      ok: false, reason: 'storage-unverified', detail: 'requested-path',
    });
  }
  assert.equal(lstat.mock.callCount(), 0);
});

test('compares paths case-insensitively and identities exactly at every Windows depth', async () => {
  const before = (await occupancyChainSnapshot(WINDOWS_DIRECTORY, { ...WINDOWS, lstat: async () => stats() })).chain;
  const equal = before.map((entry) => ({ ...entry, path: entry.path.toUpperCase() }));
  assert.equal(sameOccupancyChain(before, equal, WINDOWS), true);
  assert.equal(sameOccupancyChain(before, equal.slice(1), WINDOWS), false);
  for (const update of [{ path: 'C:\\different' }, { dev: '0' }, { ino: '9007199254740992' }]) {
    const changed = [equal[0], { ...equal[1], ...update }, ...equal.slice(2)];
    assert.equal(sameOccupancyChain(before, changed, WINDOWS), false);
  }
});

test('starts a Linux snapshot at the nearest existing ancestor and includes the root', async () => {
  const seen = [];
  const leafStats = { ...stats(10n), uid: 1000n, mode: 0o40700n };
  const result = await occupancyChainSnapshot(LINUX_DIRECTORY, {
    ...LINUX,
    lstat: async (entry, options) => {
      assert.deepEqual(options, { bigint: true });
      seen.push(entry);
      if (entry === LINUX_DIRECTORY) throw Object.assign(new Error('missing store'), { code: 'ENOENT' });
      if (entry === '/home/Account') return leafStats;
      return stats(entry === '/home' ? 20n : 30n);
    },
  });
  assert.deepEqual(seen, [LINUX_DIRECTORY, '/home/Account', '/home', '/']);
  assert.deepEqual(result, {
    ok: true,
    chain: [
      { path: '/home/Account', dev: '1096752739', ino: '10' },
      { path: '/home', dev: '1096752739', ino: '20' },
      { path: '/', dev: '1096752739', ino: '30' },
    ],
    leafStats,
  });
  assert.equal(result.leafStats, leafStats);
});

test('refuses a symlink in the middle of a Linux path', async () => {
  const lstat = async (entry) => stats(1n, entry === '/home/Account');
  assert.deepEqual(await occupancyChainSnapshot(LINUX_DIRECTORY, { ...LINUX, lstat }), REDIRECTED);
});

test('reports Linux redirection even after an incomplete component', async () => {
  const lstat = async (entry) => entry === LINUX_DIRECTORY ? undefined : stats(1n, entry === '/home/Account');
  assert.deepEqual(await occupancyChainSnapshot(LINUX_DIRECTORY, { ...LINUX, lstat }), REDIRECTED);
});

test('refuses a non-directory component in a Linux path', async () => {
  const lstat = async (entry) => entry === '/home/Account'
    ? { ...stats(), isDirectory: () => false }
    : stats();
  assert.deepEqual(await occupancyChainSnapshot(LINUX_DIRECTORY, { ...LINUX, lstat }), LINUX_UNVERIFIED);
});

test('refuses a missing Linux ancestor or an unexpected lstat error at the leaf', async () => {
  for (const [missing, code] of [['/home', 'ENOENT'], [LINUX_DIRECTORY, 'EACCES']]) {
    const lstat = async (entry) => {
      if (entry === missing) throw Object.assign(new Error('cannot stat component'), { code });
      return stats();
    };
    assert.deepEqual(await occupancyChainSnapshot(LINUX_DIRECTORY, { ...LINUX, lstat }), LINUX_UNVERIFIED);
  }
});

test('refuses Linux parent traversal and relative paths before lstat', async (t) => {
  const lstat = t.mock.fn();
  for (const directory of ['/home/alias/../occupancy', 'home/occupancy']) {
    assert.deepEqual(await occupancyChainSnapshot(directory, { ...LINUX, lstat }), LINUX_UNVERIFIED);
  }
  assert.equal(lstat.mock.callCount(), 0);
});

test('compares every Linux chain component and treats path case as significant', async () => {
  const before = (await occupancyChainSnapshot(LINUX_DIRECTORY, { ...LINUX, lstat: async () => stats() })).chain;
  const equal = before.map((entry) => ({ ...entry }));
  assert.equal(sameOccupancyChain(before, equal, LINUX), true);
  assert.equal(sameOccupancyChain(before, equal.slice(1), LINUX), false);
  for (const update of [{ path: '/home/account' }, { dev: '0' }, { ino: '9007199254740992' }]) {
    const changed = [equal[0], { ...equal[1], ...update }, ...equal.slice(2)];
    assert.equal(sameOccupancyChain(before, changed, LINUX), false);
  }
});
