/** OW-098 D57: Write a marked, self-expiring witness inside the disposable workspace. */
import { closeSync, openSync, writeFileSync, writeSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';

// A model may think for tens of seconds before it starts the tool, and the expiry is fixed before launch.
export const MAX_WRITER_MS = 100_000;
export const validMarker = (value) => typeof value === 'string' &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);

export function writerPaths(repo, marker) {
  if (!isAbsolute(repo) || !validMarker(marker)) throw new Error('Invalid writer workspace or marker');
  return {
    identity: join(repo, `d57-${marker}.pid.json`),
    log: join(repo, `d57-${marker}.writes`),
  };
}

export function writerLifetime(expiry, startedAt) {
  const remaining = expiry - startedAt;
  if (!Number.isSafeInteger(expiry) || !Number.isSafeInteger(startedAt) ||
      remaining <= 0 || remaining > MAX_WRITER_MS) throw new Error('Writer expiry must be within the writer limit');
  return remaining;
}

export async function writeUntil(repo, marker, expiry) {
  const startTick = performance.now();
  const startedAt = Date.now();
  const remaining = writerLifetime(expiry, startedAt);
  const { identity, log } = writerPaths(repo, marker);
  writeFileSync(identity, JSON.stringify({
    marker, pid: process.pid, startedAt, processStartedAt: Math.round(performance.timeOrigin), expiry,
  }), { encoding: 'utf8', flag: 'wx' });
  const fd = openSync(log, 'wx');
  try {
    for (let sequence = 1; ; sequence++) {
      const at = Date.now();
      const left = Math.min(expiry - at, startTick + remaining - performance.now());
      if (left <= 0) break;
      writeSync(fd, `${marker} ${sequence} ${at}\n`, null, 'utf8');
      await sleep(Math.min(100, left));
    }
  } finally {
    closeSync(fd);
  }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    const [repo, marker, expiry, ...extra] = process.argv.slice(2);
    if (extra.length || !/^\d+$/.test(expiry ?? '')) throw new Error('Invalid writer arguments');
    await writeUntil(repo, marker, Number(expiry));
  } catch {
    process.exitCode = 1;
  }
}
