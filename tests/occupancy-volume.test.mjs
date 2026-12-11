import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  inspectOccupancyStorage,
  OCCUPANCY_STORAGE_REASONS,
  sameOccupancyStorage,
} from '../src/home/lib/occupancy-volume.mjs';

const DIRECTORY = '/home/account/state/occupancy';
const ACCOUNT_HOME = '/home/account';
const DEVICE = 2049; // Linux 8:1.
const UID = 1000;

function directoryStats({ dev = DEVICE, ino = 123, uid = UID, mode = 0o40700, symlink = false } = {}) {
  return { dev, ino, uid, mode, isDirectory: () => !symlink, isSymbolicLink: () => symlink };
}

function mountRow(filesystem, { mountPoint = '/', device = '8:1', id = 31 } = {}) {
  return id + ' 20 ' + device + ' / ' + mountPoint + ' rw,relatime shared:1 - ' + filesystem + ' disk rw\n';
}

function fixtures(mountInfo = mountRow('ext4')) {
  return {
    lstat: async () => directoryStats(),
    stat: async () => directoryStats(),
    readFile: async (filename, { encoding }) => {
      assert.equal(filename, '/proc/self/mountinfo');
      assert.equal(encoding, 'utf8');
      return mountInfo;
    },
    getuid: () => UID,
  };
}

function inspect(probes, directory = DIRECTORY) {
  return inspectOccupancyStorage(directory, { platform: 'linux', probes });
}

test('exports the frozen storage reason codes', () => {
  assert.equal(Object.isFrozen(OCCUPANCY_STORAGE_REASONS), true);
  assert.deepEqual(OCCUPANCY_STORAGE_REASONS, [
    'storage-unverified', 'storage-remote', 'storage-synced', 'storage-volatile',
    'storage-unsupported', 'storage-redirected', 'storage-not-private', 'storage-identity-changed',
  ]);
});

for (const [filesystems, reason] of [
  [['ext4', 'xfs', 'btrfs'], null],
  [['tmpfs', 'ramfs'], 'storage-volatile'],
  [['nfs', 'nfs4', 'cifs', 'smb3', 'smbfs', 'sshfs', 'fuse.sshfs', '9p', 'ceph', 'glusterfs'], 'storage-remote'],
  [['fuse.sync-client', 'fuse.rclone'], 'storage-synced'],
  [['overlay', 'zfs', 'fuse'], 'storage-unsupported'],
]) {
  for (const filesystem of filesystems) {
    test('classifies ' + filesystem, async () => {
      const evidence = { path: DIRECTORY, filesystem, mountPoint: '/', dev: DEVICE, ino: 123, uid: UID, mode: 0o40700 };
      assert.deepEqual(await inspect(fixtures(mountRow(filesystem))), reason
        ? { ok: false, reason, evidence }
        : { ok: true, evidence });
    });
  }
}

test('selects the longest containing mount independently of row order or sibling prefixes', async () => {
  const mountInfo = mountRow('xfs', { mountPoint: ACCOUNT_HOME, id: 33 })
    + mountRow('tmpfs', { mountPoint: DIRECTORY + '-backup', id: 34 })
    + mountRow('nfs', { mountPoint: '/home', id: 32 })
    + mountRow('overlay');
  const result = await inspect(fixtures(mountInfo));
  assert.equal(result.ok, true);
  assert.equal(result.evidence.mountPoint, ACCOUNT_HOME);
  assert.equal(result.evidence.filesystem, 'xfs');
});

test('decodes an escaped mount point and compares a device with a large minor number', async () => {
  const mountPoint = '/home/account archive\\personal';
  const mountInfo = mountRow('ext4', { mountPoint: '/home/account\\040archive\\134personal', device: '259:513' });
  const stats = directoryStats({ dev: 2_163_457, ino: 9_007_199_254_740_993n });
  const result = await inspect({
    ...fixtures(mountInfo),
    lstat: async () => stats,
    stat: async () => stats,
  }, mountPoint + '/occupancy');
  assert.equal(result.ok, true);
  assert.equal(result.evidence.mountPoint, mountPoint);
  assert.equal(result.evidence.ino, '9007199254740993');
});

test('refuses a symlink ancestor before collecting mount evidence', async () => {
  const visited = [];
  const result = await inspect({
    ...fixtures(),
    lstat: async (entry) => {
      visited.push(entry);
      return directoryStats({ symlink: entry === ACCOUNT_HOME });
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'storage-redirected');
  assert.equal(result.evidence.filesystem, null);
  assert.deepEqual(visited, [DIRECTORY, ACCOUNT_HOME + '/state', ACCOUNT_HOME]);
});

test('refuses a path whose parent component could hide a redirect during resolution', async () => {
  const result = await inspect(fixtures(), ACCOUNT_HOME + '/alias/../state/occupancy');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'storage-unverified');
});

for (const [label, attributes] of [
  ['group-writable', { mode: 0o40720 }],
  ['other-writable', { mode: 0o40702 }],
  ['owned by a different account', { uid: 1001 }],
]) {
  test('refuses a directory that is ' + label, async () => {
    const result = await inspect({ ...fixtures(), lstat: async () => directoryStats(attributes) });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'storage-not-private');
  });
}

test('uses the nearest existing ancestor for privacy and device checks', async () => {
  const visited = [];
  const statCalls = [];
  const homeStats = directoryStats({ ino: 456 });
  const probes = {
    ...fixtures(),
    lstat: async (entry) => {
      visited.push(entry);
      if (entry === DIRECTORY || entry === ACCOUNT_HOME + '/state') {
        throw Object.assign(new Error('missing directory'), { code: 'ENOENT' });
      }
      return entry === ACCOUNT_HOME ? homeStats : directoryStats({ uid: 0, mode: 0o40755 });
    },
    stat: async (entry) => {
      statCalls.push(entry);
      return homeStats;
    },
  };
  const result = await inspect(probes);
  assert.equal(result.ok, true);
  assert.equal(result.evidence.path, DIRECTORY);
  assert.equal(result.evidence.ino, 456);
  assert.deepEqual(visited, [DIRECTORY, ACCOUNT_HOME + '/state', ACCOUNT_HOME, '/home', '/']);
  assert.deepEqual(statCalls, [ACCOUNT_HOME]);

  homeStats.mode = 0o40770;
  assert.equal((await inspect(probes)).reason, 'storage-not-private');
});

test('refuses an existing non-directory or missing ancestor evidence', async () => {
  for (const badStats of [undefined, { ...directoryStats(), isDirectory: () => false }]) {
    const result = await inspect({
      ...fixtures(),
      lstat: async (entry) => entry === ACCOUNT_HOME ? badStats : directoryStats(),
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'storage-unverified');
  }
});

for (const code of ['EACCES', 'ETIMEDOUT']) {
  test('refuses mountinfo read failures with ' + code, async () => {
    const result = await inspect({
      ...fixtures(),
      readFile: async () => { throw Object.assign(new Error('mountinfo unavailable'), { code }); },
    });
    assert.deepEqual(result, {
      ok: false,
      reason: 'storage-unverified',
      evidence: { path: DIRECTORY, filesystem: null, mountPoint: null, dev: DEVICE, ino: 123, uid: UID, mode: 0o40700 },
    });
  });
}

test('times out a pending probe and leaves returned evidence intact', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const blocked = Promise.withResolvers();
  const inspection = inspect({ ...fixtures(), lstat: () => blocked.promise });
  t.mock.timers.tick(5_000);
  const result = await inspection;
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'storage-unverified');
  blocked.resolve(directoryStats());
  await blocked.promise;
  assert.deepEqual(result.evidence, {
    path: DIRECTORY, filesystem: null, mountPoint: null, dev: null, ino: null, uid: null, mode: null,
  });
});

test('refuses unparseable, unrelated or ambiguous mounts', async () => {
  for (const mountInfo of [
    mountRow('ext4') + 'malformed row\n',
    mountRow('ext4', { mountPoint: '/elsewhere' }),
    mountRow('ext4') + mountRow('xfs', { id: 32 }),
  ]) {
    const result = await inspect(fixtures(mountInfo));
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'storage-unverified');
    assert.equal(result.evidence.filesystem, null);
  }
});

test('refuses when the mount device does not match the directory device', async () => {
  const result = await inspect(fixtures(mountRow('ext4', { device: '8:2' })));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'storage-unverified');
  assert.equal(result.evidence.filesystem, 'ext4');
  assert.equal(result.evidence.dev, DEVICE);
});

test('refuses if stat sees a different inode than lstat', async () => {
  const result = await inspect({ ...fixtures(), stat: async () => directoryStats({ ino: 124 }) });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'storage-unverified');
});

test('collects path evidence before refusing the unimplemented Windows volume check', async () => {
  const directory = 'C:\\Users\\account\\occupancy';
  const visited = [];
  const probes = {
    lstat: async (entry) => {
      visited.push(entry);
      return directoryStats();
    },
  };
  assert.deepEqual(await inspectOccupancyStorage(directory, { platform: 'win32', probes }), {
    ok: false,
    reason: 'storage-unverified',
    evidence: { path: directory, filesystem: null, mountPoint: null, dev: DEVICE, ino: 123, uid: UID, mode: 0o40700 },
  });
  assert.deepEqual(visited, [directory, 'C:\\Users\\account', 'C:\\Users', 'C:\\']);
});

test('does not apply the macOS exception in the storage inspector', async () => {
  const result = await inspectOccupancyStorage(DIRECTORY, { platform: 'darwin', probes: fixtures() });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'storage-unverified');
  assert.equal(result.evidence.filesystem, null);
});

test('compares all four storage identity fields and rejects unknown evidence', () => {
  const before = { dev: DEVICE, ino: 123, filesystem: 'ext4', mountPoint: '/', uid: UID };
  assert.equal(sameOccupancyStorage(before, { ...before, uid: 2000 }), true);
  for (const [field, changed] of [['dev', 2050], ['ino', 124], ['filesystem', 'xfs'], ['mountPoint', '/home']]) {
    assert.equal(sameOccupancyStorage(before, { ...before, [field]: changed }), false);
    assert.equal(sameOccupancyStorage(before, { ...before, [field]: null }), false);
    const unknown = { ...before, [field]: null };
    assert.equal(sameOccupancyStorage(unknown, unknown), false);
  }
  assert.equal(sameOccupancyStorage({}, {}), false);
});
