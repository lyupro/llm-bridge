/** Applies OW-098 D44/D45 to the raw Windows probe facts. */
import { win32 } from 'node:path';
import { isWindowsSid, parseWindowsSddl } from './windows-sddl.mjs';

// D53: The probe is unproven on ReFS. Accepting ReFS requires a separate release after a suitable host test.
const LOCAL_FILE_SYSTEMS = new Set(['NTFS']);
const UNSUPPORTED_DRIVE_TYPES = new Set([2, 5, 6]);
const REPARSE_POINT = 0x400;
const SYNC_ATTRIBUTES = 0x1000 | 0x80000 | 0x100000 | 0x40000 | 0x400000;
const TEMPORARY_OR_ROAMING = 0x1 | 0x2;

const SYSTEM = 'S-1-5-18';
const ADMINISTRATORS = 'S-1-5-32-544';
const TRUSTED_INSTALLER = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464';
// D45 R2 permits ordinary ancestor grants that cannot replace or take control of a component.
const REPLACEMENT_RIGHTS = 0x10000 | 0x40 | 0x40000 | 0x80000; // DELETE, DELETE_CHILD, WRITE_DAC, WRITE_OWNER
const STORE_WRITE_RIGHTS = REPLACEMENT_RIGHTS | 0x2 | 0x4 | 0x10 | 0x100; // WRITE_DATA, APPEND_DATA, WRITE_EA, WRITE_ATTRIBUTES

const FACT_KEYS = ['requested', 'userSid', 'components', 'disk', 'shellFolders', 'syncRoots', 'profile'];
const COMPONENT_KEYS = ['path', 'attributes', 'sddl'];
const DISK_KEYS = ['fileSystem', 'driveType', 'volumeSerial'];
const PROFILE_KEYS = ['roaming', 'status'];

function isRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasKeys(value, keys) {
  return isRecord(value) && Reflect.ownKeys(value).length === keys.length
    && keys.every((key) => Object.hasOwn(value, key));
}

function isUint32(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function isComponent(value) {
  return hasKeys(value, COMPONENT_KEYS) && typeof value.path === 'string'
    && isUint32(value.attributes) && typeof value.sddl === 'string';
}

function hasFactsSchema(facts) {
  if (!hasKeys(facts, FACT_KEYS)) return false;
  const { requested, userSid, components, disk, shellFolders, syncRoots, profile } = facts;
  return typeof requested === 'string' && isWindowsSid(userSid)
    && Array.isArray(components) && components.length > 0 && Array.from(components).every(isComponent)
    && hasKeys(disk, DISK_KEYS) && typeof disk.fileSystem === 'string'
    && Number.isInteger(disk.driveType) && typeof disk.volumeSerial === 'string'
    && isRecord(shellFolders) && Reflect.ownKeys(shellFolders).every((key) =>
      typeof key === 'string' && typeof shellFolders[key] === 'string')
    && Array.isArray(syncRoots) && Array.from(syncRoots).every((root) => typeof root === 'string')
    && hasKeys(profile, PROFILE_KEYS) && typeof profile.roaming === 'boolean' && isUint32(profile.status);
}

const DRIVE_PATH = /^[a-z]:\\/i;

function normalizeWindowsPath(value) {
  if (typeof value !== 'string') return null;
  const separated = value.replaceAll('/', '\\');
  const drive = DRIVE_PATH.test(separated);
  if (!drive && !/^\\\\[^\\]/.test(separated)) return null;
  const root = separated.slice(0, drive ? 3 : 2);
  const parts = separated.slice(root.length).split(/\\+/).filter(Boolean);
  // Dot segments and Win32 trailing-dot or space normalization can obscure a redirect.
  if ((!drive && parts.length < 2) || parts.some((part) => /[<>:"|?*\x00-\x1f]|[. ]$/.test(part))) return null;
  return (root + parts.join('\\')).toLowerCase();
}

function containsPath(root, path) {
  return path === root || path.startsWith(root.endsWith('\\') ? root : root + '\\');
}

function checkComponentChain(components, requested, chain) {
  if (!Array.isArray(chain) || chain.length === 0) return components[0].path;

  // The 2026-12-17 arbiter review found that facts without the store row were accepted.
  // Start at the live leaf, which can be an ancestor when inspecting an absent store for creation.
  const leafPath = chain[0]?.path;
  const leaf = normalizeWindowsPath(leafPath);
  if (!leaf) return typeof leafPath === 'string' ? leafPath : components[0].path;
  let expected = requested;
  while (expected !== leaf) {
    const parent = win32.dirname(expected);
    if (parent === expected) return leafPath;
    expected = parent;
  }

  for (let index = 0; index < chain.length; index += 1) {
    const entry = chain[index];
    const component = components[index];
    const entryPath = isRecord(entry) ? entry.path : null;
    if (expected === null || normalizeWindowsPath(entryPath) !== expected) {
      return typeof entryPath === 'string' ? entryPath : component?.path ?? expected ?? requested;
    }
    if (!component || normalizeWindowsPath(component.path) !== expected) return component?.path ?? entryPath;
    const parent = win32.dirname(expected);
    expected = parent === expected ? null : parent;
  }
  return components[chain.length]?.path ?? expected;
}

function daclRefusal(sddl, store, allowed) {
  const parsed = parseWindowsSddl(sddl);
  if (!parsed.ok) {
    const reason = parsed.reason === 'null-dacl' ? 'storage-not-private' : 'storage-unverified';
    return { reason, rule: parsed.reason };
  }
  if (parsed.dacl.aces.some((ace) => ace.type === 'D')) {
    return { reason: 'storage-unverified', rule: 'deny-ace' };
  }
  if (!parsed.owner) return { reason: 'storage-unverified', rule: 'missing-owner' };
  if (!allowed.has(parsed.owner) && (store || parsed.owner !== TRUSTED_INSTALLER)) {
    return { reason: 'storage-not-private', rule: 'foreign-owner' };
  }
  const forbidden = store ? STORE_WRITE_RIGHTS : REPLACEMENT_RIGHTS;
  if (parsed.dacl.aces.some((ace) => !ace.flags.includes('IO') && !allowed.has(ace.sid)
      && (ace.accessMask & forbidden) !== 0)) {
    return { reason: 'storage-not-private', rule: 'forbidden-grant' };
  }
  return null;
}

export function judgeWindowsStorage(facts, options) {
  const evidence = { fileSystem: null, driveType: null, volumeSerial: null, componentPath: null, rule: null };
  const refuse = (reason, rule, componentPath = null) => ({
    ok: false, reason, evidence: { ...evidence, componentPath, rule },
  });
  if (!hasFactsSchema(facts)) return refuse('storage-unverified', 'schema');
  const requested = normalizeWindowsPath(options?.requestedPath);
  if (!requested || !DRIVE_PATH.test(requested) || normalizeWindowsPath(facts.requested) !== requested) {
    return refuse('storage-unverified', 'requested-path');
  }

  const { disk, components, syncRoots, shellFolders, profile, userSid } = facts;
  evidence.fileSystem = disk.fileSystem || null;
  evidence.driveType = disk.driveType;
  evidence.volumeSerial = disk.volumeSerial.trim() ? disk.volumeSerial : null;
  if (disk.driveType === 4) return refuse('storage-remote', 'drive-type');
  if (UNSUPPORTED_DRIVE_TYPES.has(disk.driveType)) return refuse('storage-unsupported', 'drive-type');
  if (disk.driveType !== 3) return refuse('storage-unverified', 'drive-type');
  if (!LOCAL_FILE_SYSTEMS.has(disk.fileSystem.toUpperCase())) return refuse('storage-unsupported', 'file-system');
  if (evidence.volumeSerial === null) return refuse('storage-unverified', 'volume-serial');

  const chainFailure = checkComponentChain(components, requested, options.chain);
  if (chainFailure !== null) return refuse('storage-unverified', 'component-chain', chainFailure);
  const reparse = components.find((component) => (component.attributes & REPARSE_POINT) !== 0);
  if (reparse) return refuse('storage-redirected', 'reparse-point', reparse.path);
  const synced = components.find((component) => (component.attributes & SYNC_ATTRIBUTES) !== 0);
  if (synced) return refuse('storage-synced', 'sync-attributes', synced.path);

  // User Shell Folders supplies effective paths. The probe facts carry no separate default paths.
  const shellPaths = Object.getOwnPropertyNames(shellFolders).map((name) => shellFolders[name]);
  for (const [roots, rule] of [[syncRoots, 'sync-root'], [shellPaths, 'shell-folder']]) {
    for (const root of roots) {
      const normalized = normalizeWindowsPath(root);
      if (!normalized) return refuse('storage-unverified', rule);
      if (containsPath(normalized, requested)) return refuse('storage-synced', rule, root);
    }
  }
  if (profile.roaming || (profile.status & TEMPORARY_OR_ROAMING) !== 0) return refuse('storage-synced', 'profile');

  const allowed = new Set(['S' + userSid.slice(1).toLowerCase(), SYSTEM, ADMINISTRATORS]);
  for (const component of components) {
    const store = normalizeWindowsPath(component.path) === requested;
    const failure = daclRefusal(component.sddl, store, allowed);
    if (failure) return refuse(failure.reason, failure.rule, component.path);
  }
  return { ok: true, evidence };
}
