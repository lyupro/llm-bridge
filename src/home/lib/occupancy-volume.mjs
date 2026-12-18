/** Inspects occupancy storage and reports diagnostic evidence under OW-098 D44 and D51. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { occupancyChainSnapshot, sameOccupancyChain } from './occupancy-chain.mjs';
import { judgeWindowsStorage } from './occupancy-windows-judge.mjs';
import { probeWindowsStorage } from './occupancy-windows-probe.mjs';

export const OCCUPANCY_STORAGE_REASONS = Object.freeze([
  'storage-unverified',
  'storage-remote',
  'storage-synced',
  'storage-volatile',
  'storage-unsupported',
  'storage-redirected',
  'storage-not-private',
  'storage-identity-changed',
]);

const LOCAL_FILESYSTEMS = new Set(['ext4', 'xfs', 'btrfs']);
const VOLATILE_FILESYSTEMS = new Set(['tmpfs', 'ramfs']);
const REMOTE_FILESYSTEMS = new Set([
  'nfs', 'nfs4', 'cifs', 'smb3', 'smbfs', 'sshfs', 'fuse.sshfs', '9p', 'ceph', 'glusterfs',
]);
const IDENTITY_FIELDS = ['dev', 'ino', 'filesystem', 'mountPoint'];
const STAT_FIELDS = Object.entries({ dev: 'dev', ino: 'ino', uid: 'uid', permissionBits: 'mode' });
const PROBE_TIMEOUT_MS = 5_000;

const systemProbes = {
  lstat: (entry) => fs.lstat(entry, { bigint: true }),
  stat: (entry) => fs.stat(entry, { bigint: true }),
  readFile: fs.readFile,
  getuid: process.getuid,
  probeWindowsStorage,
  judgeWindowsStorage,
};

function statEvidence(value) {
  // Keep large inode numbers exact while keeping the diagnostic evidence JSON-serializable.
  if (typeof value === 'bigint' && value >= 0n) {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : String(value);
  }
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

const MOUNT_ESCAPES = { '040': ' ', '011': '\t', '012': '\n', '134': '\\' };

function mountContains(mountPoint, directory) {
  return directory === mountPoint || directory.startsWith(mountPoint === '/' ? '/' : mountPoint + '/');
}

function containingMount(mountInfo, directory) {
  let best = null;
  let ambiguous = false;
  for (const line of mountInfo.trimEnd().split('\n')) {
    const fields = line.split(' ');
    const separator = fields.indexOf('-', 6);
    const device = /^(\d+):(\d+)$/.exec(fields[2]);
    if (separator < 6 || fields.length !== separator + 4 || fields.includes('')
        || !/^\d+$/.test(fields[0]) || !/^\d+$/.test(fields[1]) || !device
        || !fields[3].startsWith('/') || !fields[4].startsWith('/')) return null;

    if (/\\(?!040|011|012|134)/.test(fields[4])) return null;
    const mountPoint = fields[4].replace(/\\(040|011|012|134)/g, (_, code) => MOUNT_ESCAPES[code]);
    if (!mountContains(mountPoint, directory)) continue;
    if (!best || mountPoint.length > best.mountPoint.length) {
      best = { mountPoint, filesystem: fields[separator + 1], major: BigInt(device[1]), minor: BigInt(device[2]) };
      ambiguous = false;
    } else if (mountPoint === best.mountPoint) {
      ambiguous = true;
    }
  }

  return ambiguous ? null : best;
}

function matchesLinuxDevice(dev, mount) {
  const encoded = BigInt(dev);
  const major = ((encoded >> 8n) & 0xfffn) | ((encoded >> 32n) & 0xfffff000n);
  const minor = (encoded & 0xffn) | ((encoded >> 12n) & 0xffffff00n);
  return major === mount.major && minor === mount.minor;
}

function filesystemRefusal(filesystem) {
  if (LOCAL_FILESYSTEMS.has(filesystem)) return null;
  if (VOLATILE_FILESYSTEMS.has(filesystem)) return 'storage-volatile';
  if (REMOTE_FILESYSTEMS.has(filesystem)) return 'storage-remote';
  if (filesystem.startsWith('fuse.')) return 'storage-synced';
  return 'storage-unsupported';
}

async function storageRefusal(directory, platform, probes, signal, inspection) {
  const { evidence } = inspection;
  if (typeof directory !== 'string' || directory.length === 0) return 'storage-unverified';
  const paths = path.posix;
  evidence.path = paths.resolve(directory);
  // Resolving a parent component could hide a symlink that the original path would traverse.
  const components = directory.split('/');
  if (components.includes('..')) return 'storage-unverified';

  let recordedLeaf = false;
  const snapshot = await occupancyChainSnapshot(evidence.path, {
    platform,
    signal,
    lstat: async (entry) => {
      const leafStats = await probes.lstat(entry);
      // D46 preserves the leaf evidence even if an ancestor later fails or times out.
      if (leafStats && !recordedLeaf && !signal.aborted) {
        recordedLeaf = true;
        for (const [field, statKey] of STAT_FIELDS) evidence[field] = statEvidence(leafStats[statKey]);
      }
      return leafStats;
    },
  });
  if (!snapshot.ok) return snapshot.reason;
  inspection.chain = snapshot.chain;
  const [{ path: nearest }] = snapshot.chain;

  const currentUid = statEvidence(probes.getuid?.());
  if (currentUid === null || evidence.uid === null || evidence.permissionBits === null) return 'storage-unverified';
  if (evidence.uid !== currentUid || (BigInt(evidence.permissionBits) & 0o022n) !== 0n) return 'storage-not-private';
  if (platform !== 'linux') return 'storage-unverified';

  const mountInfo = await probes.readFile('/proc/self/mountinfo', { encoding: 'utf8', signal });
  signal.throwIfAborted();
  const mount = containingMount(mountInfo, evidence.path);
  if (!mount) return 'storage-unverified';
  evidence.filesystem = mount.filesystem;
  evidence.mountPoint = mount.mountPoint;
  if (!mountContains(mount.mountPoint, nearest)) return 'storage-unverified';

  const stats = await probes.stat(nearest);
  signal.throwIfAborted();
  const statMatches = STAT_FIELDS.every(([field, statKey]) =>
    evidence[field] !== null && evidence[field] === statEvidence(stats[statKey]));
  if (!stats.isDirectory() || !statMatches || !matchesLinuxDevice(evidence.dev, mount)) return 'storage-unverified';

  return filesystemRefusal(mount.filesystem);
}

async function windowsStorageRefusal(directory, probes, signal, inspection, deadline) {
  const { evidence } = inspection;
  const { lstat = systemProbes.lstat } = probes;
  const snapshotOptions = { platform: 'win32', lstat, signal };
  const before = await occupancyChainSnapshot(directory, snapshotOptions);
  signal.throwIfAborted();
  if (!before.ok) return before.reason;

  const requestedPath = path.win32.resolve(directory);
  const [leaf] = before.chain;
  Object.assign(evidence, { path: requestedPath, dev: leaf.dev, ino: leaf.ino });
  const timeoutMs = Math.floor(deadline - performance.now());
  if (timeoutMs <= 0) return 'storage-unverified';
  const probe = await probes.probeWindowsStorage(requestedPath, { timeoutMs });
  signal.throwIfAborted();
  if (!probe.ok) {
    evidence.detail = probe.detail;
    return probe.reason;
  }

  const verdict = probes.judgeWindowsStorage(probe.facts, { requestedPath, chain: before.chain });
  Object.assign(evidence, { filesystem: verdict.evidence?.fileSystem ?? null }, verdict.evidence);
  if (!verdict.ok) return verdict.reason;

  const after = await occupancyChainSnapshot(directory, snapshotOptions);
  signal.throwIfAborted();
  const serial = probe.facts.disk.volumeSerial;
  if (!after.ok || !sameOccupancyChain(before.chain, after.chain, snapshotOptions)) {
    return 'storage-identity-changed';
  }
  inspection.chain = before.chain;
  // D45 binds the probe facts to the Node chain and the volume serial.
  if (typeof serial !== 'string' || !/^[0-9a-f]+$/i.test(serial) || BigInt('0x' + serial) !== BigInt(leaf.dev)) {
    return 'storage-identity-changed';
  }
  inspection.facts = probe.facts;
  return null;
}

/** Test probes replace the OS reads and the Windows probe and judge. */
export async function inspectOccupancyStorageWithChain(directory, { platform = process.platform, probes = systemProbes } = {}) {
  const evidence = { path: null, filesystem: null, mountPoint: null, dev: null, ino: null, uid: null, permissionBits: null };
  const inspection = { evidence, chain: null, facts: null };
  const controller = new AbortController();
  const deadline = performance.now() + PROBE_TIMEOUT_MS;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve('storage-unverified');
    }, PROBE_TIMEOUT_MS);
  });

  try {
    const reason = await Promise.race([
      platform === 'win32'
        ? windowsStorageRefusal(directory, probes, controller.signal, inspection, deadline)
        : storageRefusal(directory, platform, probes, controller.signal, inspection),
      timeout,
    ]);
    const result = reason ? { ok: false, reason, evidence } : { ok: true, evidence };
    return { result, chain: inspection.chain, facts: result.ok ? inspection.facts : null };
  } catch {
    return { result: { ok: false, reason: 'storage-unverified', evidence }, chain: inspection.chain, facts: null };
  } finally {
    clearTimeout(timer);
  }
}

export async function inspectOccupancyStorage(directory, options = {}) {
  const { result } = await inspectOccupancyStorageWithChain(directory, options);
  return result;
}

export function sameOccupancyStorage(before, after) {
  return IDENTITY_FIELDS.every((field) => before?.[field] != null && before[field] === after?.[field]);
}
