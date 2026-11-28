/** Judges a project's run rows for every reader because a second judge in the package could call a live run dead (OW-098 D4). */
import fs from 'node:fs';
import path from 'node:path';
import { liveRuns, liveRunsAmong } from '../../hooks/live-runs.mjs';
import { readJsonFileSync } from '../json-file.mjs';
import { runLiveness, workerMayBeAlive } from './run-liveness.mjs';

// Published contract for unattended callers: only append keys, never rename or remove them.
export const RUN_ROW_KEYS = Object.freeze([
  'run', 'path', 'agent', 'verdict', 'tokens', 'size', 'live', 'order_id', 'phase',
]);
export const RUN_ROWS_PROTOCOL = 1;
export const RUN_ROWS_ORDER_FILTER = 1;

const text = (value) => typeof value === 'string' && value.trim() ? value.trim() : null;
const number = (value) => typeof value === 'number' && Number.isFinite(value) ? value : null;

function readRecord(file) {
  try {
    const value = readJsonFileSync(file);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function listRunDirectories(dir) {
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name));
}

function directoryEntries(dir) {
  try {
    return listRunDirectories(dir);
  } catch {
    return [];
  }
}

function pathKey(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function runTimestamp(name, meta, status) {
  return text(meta?.finished_at)
    || text(status?.finished_at)
    || text(status?.started_at)
    || /^\d{4}-\d{2}-\d{2}_\d{6}/.exec(name)?.[0]
    || null;
}

function liveRunPaths(scan) {
  try {
    return new Set(scan().map(({ dir }) => pathKey(dir)));
  } catch {
    // OW-098 D4 protects every row when the live judge fails.
    return null;
  }
}

function judgeRun(runDir, status, meta, live, liveScanFailed, options) {
  if (live) return { verdict: 'running', keep: true };

  let verdict = text(meta?.status);
  try {
    const evidence = { ...options, runDir, status };
    const liveness = runLiveness(evidence);
    if (!meta) verdict = text(liveness.state);
    const keep = liveScanFailed || liveness.processMayBeAlive === true || workerMayBeAlive(evidence);
    return { verdict, keep };
  } catch {
    // OW-098 D4 resolves a failed liveness judgment in favor of keeping the run.
    return { verdict, keep: true };
  }
}

function projectRunRow(run, dir, livePaths, options, status) {
  // Damaged artifacts still get a row so operators can see the affected run.
  const meta = readRecord(path.join(dir, 'meta.json'));
  if (status === undefined) status = readRecord(path.join(dir, 'status.json'));
  const live = livePaths?.has(pathKey(dir)) ?? false;
  const { verdict, keep } = judgeRun(dir, status, meta, live, livePaths === null, options);
  return {
    run,
    dir,
    agent: text((meta || status)?.agent),
    verdict,
    tokens: meta ? number(meta.tokens) : null,
    timestamp: runTimestamp(run, meta, status),
    live,
    order_id: text(status?.order_id),
    phase: text(meta?.phase) ?? text(status?.phase),
    keep,
  };
}

export function projectRunRows(projectDir, options = {}) {
  const root = path.resolve(projectDir);
  const entries = directoryEntries(root);
  const livePaths = liveRunPaths(() => liveRuns(root, options));
  return entries.map(({ name }) => projectRunRow(name, path.join(root, name), livePaths, options));
}

export function projectOrderRunRows(projectDir, orderId, options = {}) {
  const id = text(orderId);
  if (id === null) throw new TypeError('projectOrderRunRows requires a non-blank orderId string');

  const root = path.resolve(projectDir);
  const statusByDir = new Map();
  for (const { name } of listRunDirectories(root)) {
    const dir = path.join(root, name);
    const status = readRecord(path.join(dir, 'status.json'));
    const recordedId = text(status?.order_id);
    // OW-098 D13 exposes unknown membership as an ordinary row so stdout readers can stop.
    if (recordedId === id || recordedId === null) statusByDir.set(dir, status);
  }
  const livePaths = liveRunPaths(() => liveRunsAmong(statusByDir.keys(), { ...options, statusByDir }));
  return Array.from(statusByDir, ([dir, status]) =>
    projectRunRow(path.basename(dir), dir, livePaths, options, status));
}
