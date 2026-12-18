import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acquireOccupancyStorageCore, qualifyOccupancyCreationSite } from '../src/home/lib/occupancy-acquisition-core.mjs';
import {
  checkOccupancyQualificationAge,
  claimOccupancyQualification,
  issueOccupancyQualification,
  OCCUPANCY_QUALIFICATION_MAX_AGE_MS,
} from '../src/home/lib/occupancy-qualification.mjs';
import { inspectOccupancyStorageWithChain } from '../src/home/lib/occupancy-volume.mjs';
import { judgeWindowsStorage } from '../src/home/lib/occupancy-windows-judge.mjs';
import { windowsFacts } from './occupancy-acquisition-fixtures.mjs';

const DIRECTORY = '/home/account/state/occupancy';
const DEVICE = 2049; // Linux 8:1.
const UID = 1000;

function directoryStats({ dev = DEVICE, ino = 123 } = {}) {
  return { dev, ino, uid: UID, mode: 0o40700, isDirectory: () => true, isSymbolicLink: () => false };
}

function linuxOptions(filesystem = 'ext4') {
  return {
    platform: 'linux',
    probes: {
      lstat: async () => directoryStats(),
      stat: async () => directoryStats(),
      readFile: async () => '31 20 8:1 / / rw,relatime shared:1 - ' + filesystem + ' disk rw\n',
      getuid: () => UID,
    },
  };
}

function acquireLinux(root, { platform, probes: { lstat, ...probes } }, monotonicNow) {
  return acquireOccupancyStorageCore({ root, platform, windowsAdmissionOpen: false, lstat, probes, monotonicNow });
}

test('qualifies the resolved root with the frozen chain captured by inspection', async () => {
  const directory = DIRECTORY + '/.';
  const options = linuxOptions();
  const { chain } = await inspectOccupancyStorageWithChain(directory, options);
  const { ok, qualification } = await acquireLinux(directory, options, () => 123);
  assert.equal(ok, true);
  assert.deepEqual(qualification, { root: DIRECTORY, platform: 'linux', chain, startedAt: 123 });
  assert.ok(Object.isFrozen(qualification));
  assert.ok(Object.isFrozen(qualification.chain));
  assert.ok(qualification.chain.every(Object.isFrozen));
  assert.equal(qualification.toJSON, undefined);
});

test('passes through a storage refusal even if the POSIX chain was captured', async () => {
  const options = linuxOptions('nfs');
  const { result, chain } = await inspectOccupancyStorageWithChain(DIRECTORY, options);
  assert.deepEqual(chain.map(({ path }) => path), [DIRECTORY, '/home/account/state', '/home/account', '/home', '/']);
  assert.equal(result.reason, 'storage-remote');
  assert.deepEqual(await acquireLinux(DIRECTORY, options, () => 0), result);
});

test('counts time spent inspecting and accepts age checks through exactly 15 seconds after claim', async () => {
  const options = linuxOptions();
  let time = 700;
  const now = () => time;
  options.probes.lstat = async (entry) => {
    if (entry === DIRECTORY) time += 1_000;
    return directoryStats();
  };

  const { qualification } = await acquireLinux(DIRECTORY, options, now);
  assert.equal(qualification.startedAt, 700);
  assert.deepEqual(claimOccupancyQualification(qualification), { ok: true });
  assert.deepEqual(checkOccupancyQualificationAge(qualification, { now }), { ok: true, ageMs: 1_000 });
  assert.equal(OCCUPANCY_QUALIFICATION_MAX_AGE_MS, 15_000);

  time = 15_700;
  assert.deepEqual(checkOccupancyQualificationAge(qualification, { now }), { ok: true, ageMs: 15_000 });
  time = 15_701;
  assert.deepEqual(checkOccupancyQualificationAge(qualification, { now }), {
    ok: false, reason: 'storage-unverified', detail: 'qualification-stale', ageMs: 15_001,
  });
  assert.deepEqual(checkOccupancyQualificationAge(qualification, { now, maxAgeMs: 15_001 }), { ok: true, ageMs: 15_001 });
});

test('uses the monotonic clock by default and allows only one claim', async () => {
  const before = performance.now();
  const { qualification } = await acquireLinux(DIRECTORY, linuxOptions());
  assert.ok(qualification.startedAt >= before);
  assert.ok(checkOccupancyQualificationAge(qualification).ageMs >= 0);
  assert.deepEqual(claimOccupancyQualification(qualification), { ok: true });
  assert.deepEqual(claimOccupancyQualification(qualification), {
    ok: false, reason: 'storage-unverified', detail: 'qualification-claimed',
  });
});

test('rejects structural copies and JSON round trips for both claim and age checks', async () => {
  const now = () => 123;
  const { chain } = await inspectOccupancyStorageWithChain(DIRECTORY, linuxOptions());
  const qualification = issueOccupancyQualification({ root: DIRECTORY, platform: 'linux', chain, startedAt: now() });
  const invalid = { ok: false, reason: 'storage-unverified', detail: 'qualification-invalid' };
  for (const forged of [{ ...qualification }, JSON.parse(JSON.stringify(qualification))]) {
    assert.deepEqual(forged, qualification);
    assert.deepEqual(claimOccupancyQualification(forged), invalid);
    assert.deepEqual(checkOccupancyQualificationAge(forged, { now }), invalid);
  }
  assert.deepEqual(checkOccupancyQualificationAge(qualification, { now }), { ok: true, ageMs: 0 });
  assert.deepEqual(claimOccupancyQualification(qualification), { ok: true });
});

test('issues frozen qualifications with an optional copied file restriction', async () => {
  const { chain } = await inspectOccupancyStorageWithChain(DIRECTORY, linuxOptions());
  const input = { root: DIRECTORY, platform: 'linux', chain, startedAt: 123 };
  const unrestricted = issueOccupancyQualification(input);
  assert.deepEqual(unrestricted, input);
  assert.ok(Object.isFrozen(unrestricted));
  assert.equal(Object.hasOwn(unrestricted, 'files'), false);

  const files = ['first.json', 'second.json'];
  const restricted = issueOccupancyQualification({ ...input, files });
  files[0] = 'replacement.json';
  assert.deepEqual(restricted, { ...input, files: ['first.json', 'second.json'] });
  assert.ok(Object.isFrozen(restricted));
  assert.ok(Object.isFrozen(restricted.files));
  for (const qualification of [unrestricted, restricted]) {
    assert.deepEqual(claimOccupancyQualification(qualification), { ok: true });
    assert.deepEqual(checkOccupancyQualificationAge(qualification, { now: () => 123 }), { ok: true, ageMs: 0 });
  }
});

test('rejects invalid file restrictions and an empty chain when issuing qualifications', async () => {
  const { chain } = await inspectOccupancyStorageWithChain(DIRECTORY, linuxOptions());
  const input = { root: DIRECTORY, platform: 'linux', chain, startedAt: 123 };
  for (const files of [null, 'store.json', [], Array(1), [1], [''], ['.'], ['..'], ['../store.json'],
    ['nested\\store.json'], ['store.json:stream'], ['store\0.json']]) {
    assert.throws(() => issueOccupancyQualification({ ...input, files }), TypeError);
  }
  assert.throws(() => issueOccupancyQualification({ ...input, chain: [] }), TypeError);
});

const WINDOWS_DIRECTORY = 'C:\\Users\\account\\occupancy';
const WINDOWS_DEVICE = 0x415f1e63n;
const WINDOWS_INODE = 9_007_199_254_740_993n;
const WINDOWS_DISK = { fileSystem: 'NTFS', driveType: 3, volumeSerial: '415F1E63' };

function windowsOptions() {
  return {
    platform: 'win32',
    probes: {
      lstat: async () => directoryStats({ dev: WINDOWS_DEVICE, ino: WINDOWS_INODE }),
      probeWindowsStorage: async () => ({ ok: true, facts: { disk: WINDOWS_DISK } }),
      judgeWindowsStorage: () => ({ ok: true, evidence: { ...WINDOWS_DISK, componentPath: null, rule: null } }),
    },
  };
}

test('Windows acquisition refuses before calling any injected probe or the clock', async (t) => {
  const options = windowsOptions();
  const { lstat, ...probes } = Object.fromEntries(Object.entries({ ...linuxOptions().probes, ...options.probes })
    .map(([name, probe]) => [name, t.mock.fn(probe)]));
  const now = t.mock.fn(() => 0);
  assert.deepEqual(await acquireOccupancyStorageCore({
    root: WINDOWS_DIRECTORY, platform: options.platform, windowsAdmissionOpen: false, lstat, probes, monotonicNow: now,
  }), {
    ok: false, reason: 'storage-unverified', evidence: { admission: 'windows-closed' },
  });
  for (const [name, probe] of Object.entries({ lstat, ...probes, now })) {
    assert.equal(probe.mock.callCount(), 0, name);
  }
});

test('inspection returns no Windows chain when the second snapshot disagrees', async () => {
  const options = windowsOptions();
  let probed = false;
  options.probes.lstat = async (entry) => directoryStats({
    dev: WINDOWS_DEVICE,
    ino: probed && entry === 'C:\\Users' ? WINDOWS_INODE - 1n : WINDOWS_INODE,
  });
  options.probes.probeWindowsStorage = async () => {
    probed = true;
    return { ok: true, facts: { disk: WINDOWS_DISK } };
  };
  const { result, chain, facts } = await inspectOccupancyStorageWithChain(WINDOWS_DIRECTORY, options);
  assert.equal(result.reason, 'storage-identity-changed');
  assert.equal(chain, null);
  assert.equal(facts, null);
});

const WINDOWS_ANCESTORS = ['C:\\Users\\account', 'C:\\Users', 'C:\\'];

function ancestorProbeOptions() {
  const options = windowsOptions();
  const chain = WINDOWS_ANCESTORS.map((path) => ({ path, dev: String(WINDOWS_DEVICE), ino: String(WINDOWS_INODE) }));
  options.probes.judgeWindowsStorage = judgeWindowsStorage;
  options.probes.probeWindowsStorage = async (requested) => {
    assert.equal(requested, WINDOWS_DIRECTORY);
    return { ok: true, facts: { ...windowsFacts(chain), requested } };
  };
  return options;
}

test('Windows inspection refuses ancestor facts when the store exists in the live chain', async () => {
  const { result, chain, facts } = await inspectOccupancyStorageWithChain(WINDOWS_DIRECTORY, ancestorProbeOptions());
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'storage-unverified');
  assert.equal(result.evidence.rule, 'component-chain');
  assert.equal(result.evidence.componentPath, WINDOWS_ANCESTORS[0]);
  assert.equal(chain, null);
  assert.equal(facts, null);
});

test('Windows inspection and creation-site qualification accept facts for the nearest existing ancestor', async () => {
  const options = ancestorProbeOptions();
  const directoryLstat = options.probes.lstat;
  const lstat = async (entry) => {
    if (entry === WINDOWS_DIRECTORY) throw Object.assign(new Error('missing store'), { code: 'ENOENT' });
    return directoryLstat(entry);
  };
  options.probes.lstat = lstat;

  const { result, chain, facts } = await inspectOccupancyStorageWithChain(WINDOWS_DIRECTORY, options);
  assert.equal(result.ok, true);
  assert.deepEqual(chain.map(({ path }) => path), WINDOWS_ANCESTORS);
  assert.deepEqual(facts.components.map(({ path }) => path), WINDOWS_ANCESTORS);

  const site = await qualifyOccupancyCreationSite({
    ...options, lstat, root: WINDOWS_DIRECTORY, windowsAdmissionOpen: true,
  });
  assert.equal(site.ok, true);
  assert.equal(site.qualification.root, WINDOWS_DIRECTORY);
  assert.deepEqual(site.qualification.chain, chain);
});
