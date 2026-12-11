/** Captures the directory identities needed to compare the full occupancy path under OW-098 D46. */
import path from 'node:path';

const DRIVE_PATH = /^[a-z]:\\/i;

export function isWindowsDrivePath(entry) {
  return typeof entry === 'string' && DRIVE_PATH.test(entry) && !entry.split(/[/\\]/).includes('..');
}

export async function occupancyChainSnapshot(directory, { platform = process.platform, lstat, signal }) {
  if (typeof lstat !== 'function') throw new TypeError('lstat must be a function');
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path.posix;
  const valid = windows
    ? isWindowsDrivePath(directory)
    : typeof directory === 'string' && paths.isAbsolute(directory) && !directory.split('/').includes('..');
  if (!valid) {
    return windows
      ? { ok: false, reason: 'storage-unverified', detail: 'requested-path' }
      : { ok: false, reason: 'storage-unverified' };
  }

  const chain = [];
  let leafStats = null;
  let incomplete = false;
  let entry = paths.resolve(directory);
  for (;;) {
    if (windows) signal?.throwIfAborted();
    const parent = paths.dirname(entry);
    let stats;
    try {
      stats = await lstat(entry, { bigint: true });
      if (!stats) incomplete = true;
    } catch (error) {
      if (error?.code !== 'ENOENT' || leafStats !== null || entry === parent) incomplete = true;
    }
    signal?.throwIfAborted();
    if (stats) {
      leafStats ??= stats;
      if (stats.isSymbolicLink()) return { ok: false, reason: 'storage-redirected' };
      if (!stats.isDirectory() || (windows && (typeof stats.dev !== 'bigint' || typeof stats.ino !== 'bigint'))) {
        incomplete = true;
      } else {
        chain.push({ path: entry, dev: String(stats.dev), ino: String(stats.ino) });
      }
    }
    if (entry === parent) break;
    entry = parent;
  }

  if (!incomplete && leafStats !== null) return { ok: true, chain, leafStats };
  return windows
    ? { ok: false, reason: 'storage-unverified', detail: 'lstat' }
    : { ok: false, reason: 'storage-unverified' };
}

export function sameOccupancyChain(a, b, { platform }) {
  if (typeof platform !== 'string') throw new TypeError('platform must be a string');
  const pathKey = platform === 'win32' ? (entry) => entry.toLowerCase() : (entry) => entry;
  return a.length === b.length && a.every(({ path, dev, ino }, index) =>
    pathKey(path) === pathKey(b[index].path) && dev === b[index].dev && ino === b[index].ino);
}
