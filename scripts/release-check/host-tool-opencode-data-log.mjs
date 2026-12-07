/**
 * Keeps declared append-only logs of a data-root snapshot private. Plan_84 D11 lets one
 * guarded case grow OpenCode's own log only with untouched earlier bytes and a validated suffix.
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { types } from 'node:util';

const maxBytes = 64n * 1024n * 1024n;
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const states = new WeakMap();
const windows = process.platform === 'win32';
const pathKey = (name) => windows ? name.toLowerCase() : name;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export class AppendLogSnapshotError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function declareAppendLogs(paths = [], reservedRootNames) {
  if (!Array.isArray(paths)) throw new AppendLogSnapshotError('invalid-append-logs');
  const logs = new Map();
  for (let index = 0; index < paths.length; index++) {
    const path = Object.getOwnPropertyDescriptor(paths, index)?.value;
    if (typeof path !== 'string' || /[\\:\0]/.test(path) || path.split('/').some((part) =>
      !part || part === '.' || part === '..' || (windows && /[ .]$/.test(part)))) {
      throw new AppendLogSnapshotError('invalid-append-logs');
    }
    const key = pathKey(path);
    // The existing private stores must retain their own capture and comparison rules.
    if (logs.has(key) || reservedRootNames.includes(key)) throw new AppendLogSnapshotError('invalid-append-logs');
    logs.set(key, { path, state: null });
  }
  const handle = Object.freeze({});
  states.set(handle, logs);
  return handle;
}

function assertStable(expected, actual) {
  const fields = ['dev', 'ino', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'];
  if (fields.some((field) => expected[field] !== actual[field])) {
    throw new AppendLogSnapshotError('unstable-source');
  }
}

async function capture(file, stat, relative) {
  if (stat.isSymbolicLink()) throw new AppendLogSnapshotError('link-refused');
  if (!stat.isFile()) throw new AppendLogSnapshotError('unsupported-entry');
  if (stat.nlink !== 1n) throw new AppendLogSnapshotError('link-refused');
  if (stat.size > maxBytes) throw new AppendLogSnapshotError('append-log-too-large');

  // Plan_84 D11 keeps log bytes private. Bound the read by the checked size,
  // and verify the open file so replacement or growth during capture fails.
  const handle = await fs.open(file, readFlags);
  try {
    assertStable(stat, await handle.stat({ bigint: true }));
    const size = Number(stat.size);
    const bytes = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
      if (!bytesRead) throw new AppendLogSnapshotError('unstable-source');
      offset += bytesRead;
    }
    assertStable(stat, await handle.stat({ bigint: true }));
    return { relative, size, bytes, digest: sha256(bytes), dev: stat.dev, ino: stat.ino };
  } finally {
    await handle.close();
  }
}

export async function captureDeclaredLog(declarations, relative, file, stat) {
  const log = states.get(declarations).get(pathKey(relative));
  if (!log) return false;
  // The inventory walk rejects linked and Windows reparse entries from readdir
  // before capture. The stat and handle checks also reject file-level aliases.
  if (log.state) throw new AppendLogSnapshotError('unstable-source');
  log.state = await capture(file, stat, relative);
  return true;
}

function acceptedSuffix(validate, path, suffix) {
  if (typeof validate !== 'function') return false;
  try {
    // Preserve a BOM as part of the text supplied to the validator.
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(suffix);
    const accepted = validate(path, text);
    // The decision is synchronous. Contain a rejected async result as well.
    if (types.isPromise(accepted)) Promise.resolve(accepted).catch(() => {});
    return accepted === true;
  } catch {
    return false;
  }
}

export function compareAppendLogs(before, after, validate) {
  const left = states.get(before);
  const right = states.get(after);
  if (left.size !== right.size || [...left].some(([key, { path }]) => right.get(key)?.path !== path)) return null;

  const reasons = new Set();
  let logBytesAppended = 0;
  // Plan_84 D11 and arbiter-plan84-s4c3b3-log-2026-12-07 Pre-mortem 2 require
  // identity checks even at equal size and authorization for each intra-case append.
  for (const [key, { path, state: old }] of left) {
    const current = right.get(key).state;
    if (!old && !current) continue;
    if (!old || !current || old.relative !== current.relative ||
        old.dev !== current.dev || old.ino !== current.ino || current.size < old.size) {
      reasons.add('log-changed');
      continue;
    }
    const suffix = current.bytes.subarray(old.size);
    const prefixDigest = suffix.length ? sha256(current.bytes.subarray(0, old.size)) : current.digest;
    if (prefixDigest !== old.digest || (suffix.length && suffix.at(-1) !== 0x0a)) {
      reasons.add('log-changed');
    } else if (suffix.length) {
      if (acceptedSuffix(validate, path, suffix)) logBytesAppended += suffix.length;
      else reasons.add('log-record-unauthorized');
    }
  }
  return { reasons, hasDeclarations: left.size > 0, logBytesAppended, includes: (path) => left.has(pathKey(path)) };
}
