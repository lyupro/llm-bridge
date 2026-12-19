/** Checks the named run's local records without resolving a run name or searching siblings. */
import fs from 'node:fs';
import path from 'node:path';
import { readJsonFileSync } from '../src/home/lib/json-file.mjs';

export function isFullPath(value) {
  // A Windows path such as \runs\one still depends on the caller's current drive.
  return typeof value === 'string' && path.isAbsolute(value) &&
    (process.platform !== 'win32' || path.parse(value).root.length > 1);
}

export function fullRunFolder(run) {
  // OW-142 D3 uses only the supplied run path because name lookup starts git and inspects siblings.
  if (!isFullPath(run)) throw new Error('Pass the full path to the run folder.');
  return path.resolve(run);
}

export function runFile(runDir, name, { optional = false } = {}) {
  const file = path.join(runDir, name);
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!entry && optional) return null;
  if (!entry) throw new Error(`${name} is missing.`);
  if (!entry.isFile()) throw new Error(`Run must contain ${name} as a regular file.`);
  return file;
}

export function readRunRecord(runDir, name) {
  const record = readJsonFileSync(runFile(runDir, name));
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new Error(`${name} must contain a run record.`);
  }
  return record;
}

export function checkNotRunning(status) {
  if (status.state === 'running') throw new Error('status.json still records the run as running.');
}

export function checkStatus(status, meta) {
  checkNotRunning(status);
  // Older status records may leave out individual facts that are present in the verdict.
  for (const key of ['agent', 'phase', 'status']) {
    if (Object.hasOwn(status, key) && (status[key] ?? null) !== (meta[key] ?? null)) {
      throw new Error(`status.json#${key} contradicts meta.json#${key}.`);
    }
  }
}
