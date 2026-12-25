/** Judges a project's run rows for every reader because a second judge in the package could call a live run dead (OW-098 D4). */
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { liveRuns, liveRunsAmong } from '../../hooks/live-runs.mjs';
import { HEARTBEAT_STALE_MS, heartbeatAge } from '../heartbeat.mjs';
import { markStoredProcessStartProbe } from '../process-identity.mjs';
import { readTargetedProcessStarts } from '../process-start-listing.mjs';
import { readPublishedSettlement } from '../runner/published-settlement.mjs';
import { RUN_ID_FILE } from '../runner/run-id.mjs';
import { readRecordFact } from './record-fact.mjs';
import { canonicalProjectName } from './run-attempt-id.mjs';
import { runLiveness, workerMayBeAlive } from './run-liveness.mjs';
import { readRowAttempt, rowAttemptOrderId } from './run-row-attempt.mjs';

// Published contract for unattended callers: only append keys, never rename or remove them.
export const RUN_ROW_KEYS = Object.freeze([
  'run', 'path', 'agent', 'verdict', 'tokens', 'size', 'live', 'order_id', 'phase',
  'schema', 'runId', 'orderId', 'lifecycle', 'outcome', 'outcomeReason', 'endCause', 'repositoryIdentity',
]);
export const RUN_ROWS_PROTOCOL = 2;
export const RUN_ROWS_ORDER_FILTER = 1;
export const RUN_ROWS_PRUNE_SNAPSHOT = 1;

const text = (value) => typeof value === 'string' && value.trim() ? value.trim() : null;
const number = (value) => typeof value === 'number' && Number.isFinite(value) ? value : null;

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

function readPruneRecord(dir) {
  const stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory()) return null;
  return {
    directory: [stat.dev, stat.ino, stat.birthtimeNs],
    attempt: readRecordFact(path.join(dir, RUN_ID_FILE)),
    status: readRecordFact(path.join(dir, 'status.json')),
  };
}

// OW-149: a grant may trust start times alone, but deletion cannot be undone. A recent heartbeat keeps
// the start unknown, so prune retains the run until its folder has been quiet for five minutes.
function recentlyActive(runDir) {
  const age = heartbeatAge(runDir);
  return age !== null && age <= HEARTBEAT_STALE_MS;
}

function readableRecord({ attempt, status }) {
  return [attempt, status].every(({ kind }) => kind === 'present' || kind === 'absent');
}

export function createPruneSnapshot(projectDirs) {
  const records = new Map();
  for (const project of projectDirs) {
    const root = path.resolve(project);
    for (const { name } of directoryEntries(root)) {
      const dir = path.join(root, name);
      records.set(dir, readPruneRecord(dir));
    }
  }

  const candidates = new Map();
  for (const [runDir, record] of records) {
    if (!record?.status.value) continue;
    // Let the existing judge check the signal before asking for a start time.
    workerMayBeAlive({
      runDir, status: record.status.value,
      probe(pid) { if (!recentlyActive(runDir)) candidates.set(runDir, pid); return null; },
    });
  }
  const startOf = readTargetedProcessStarts(candidates.values());
  const matches = (dir, record) => record !== null && isDeepStrictEqual(records.get(dir), record);
  const probe = markStoredProcessStartProbe((pid, { runDir, status }) => {
    if (candidates.get(runDir) !== pid || !isDeepStrictEqual(records.get(runDir)?.status.value, status)) {
      return null;
    }
    if (recentlyActive(runDir)) return null;
    return startOf(pid);
  });
  return Object.freeze({
    matches,
    probe,
    recheckRun(runDir) {
      const record = readPruneRecord(runDir);
      if (record && !readableRecord(record)) return { keep: true, unreadable: true };
      if (!matches(runDir, record)) return { keep: true };
      const status = record.status.value ?? null;
      return { keep: judgeRun(runDir, status, null, false, false, { probe }).keep };
    },
  });
}

function runNamesFor(projectDir) {
  let project;
  return (runName) => ({
    runName,
    // D18 lookup stays lazy so D35 can handle an absent publication without reading the ID.
    get projectName() {
      if (project === undefined) {
        try {
          project = { name: canonicalProjectName(projectDir) };
        } catch (error) {
          project = { error };
        }
      }
      if ('error' in project) throw project.error;
      return project.name;
    },
  });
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
  if (live) return { verdict: 'running', keep: true, liveness: { state: 'running' } };

  let verdict = text(meta?.status);
  try {
    const evidence = { ...options, runDir, status };
    const liveness = runLiveness(evidence);
    if (!meta) verdict = text(liveness.state);
    // OW-147 displayOnly skips the closing-worker probe because display rows never authorize deletion.
    const keep = options.displayOnly === true || liveScanFailed
      || liveness.processMayBeAlive === true || workerMayBeAlive(evidence);
    return { verdict, keep, liveness };
  } catch {
    // OW-098 D4 resolves a failed liveness judgment in favor of keeping the run.
    return { verdict, keep: true, liveness: null };
  }
}

function projectRunRow(run, dir, livePaths, options, names, statusFact, publication) {
  // Damaged artifacts still get a row so operators can see the affected run.
  const metaFact = readRecordFact(path.join(dir, 'meta.json'));
  statusFact ??= readRecordFact(path.join(dir, 'status.json'));
  const meta = metaFact.value ?? null;
  const status = statusFact.value ?? null;
  const live = livePaths?.has(pathKey(dir)) ?? false;
  const { verdict, keep, liveness } = judgeRun(dir, status, meta, live, livePaths === null, options);
  const attempt = readRowAttempt({ runDir: dir, names, status, liveness, statusFact, metaFact, publication });
  return {
    run,
    dir,
    agent: text((meta || status)?.agent),
    verdict,
    tokens: meta ? number(meta.tokens) : null,
    timestamp: runTimestamp(run, meta, status),
    live,
    order_id: attempt.orderId,
    phase: text(meta?.phase) ?? text(status?.phase),
    keep,
    ...attempt,
  };
}

export function projectRunRows(projectDir, options = {}) {
  const root = path.resolve(projectDir);
  const namesFor = runNamesFor(root);
  const entries = directoryEntries(root);
  if (options.pruneSnapshot) {
    const snapshot = options.pruneSnapshot;
    const matchedDirs = new Set();
    const records = entries.map(({ name }) => {
      const dir = path.join(root, name);
      const record = readPruneRecord(dir);
      if (snapshot.matches(dir, record)) matchedDirs.add(dir);
      return { name, dir, record };
    });
    const statusByDir = new Map(records.map(({ dir, record }) => [dir, record?.status.value ?? null]));
    const identityOptions = {
      probe: markStoredProcessStartProbe(
        (pid, evidence) => matchedDirs.has(evidence.runDir) ? snapshot.probe(pid, evidence) : null,
      ),
    };
    const livePaths = liveRunPaths(() => liveRunsAmong(statusByDir.keys(), { statusByDir, identityOptions }));
    return records.map(({ name, dir, record }) => {
      const row = projectRunRow(name, dir, livePaths, identityOptions, namesFor(name),
        record?.status ?? { kind: 'absent' });
      if (!matchedDirs.has(dir)) row.keep = true;
      return row;
    });
  }
  const livePaths = liveRunPaths(() => liveRuns(root, options));
  return entries.map(({ name }) => projectRunRow(name, path.join(root, name), livePaths, options, namesFor(name)));
}

export function projectOrderRunRows(projectDir, orderId, options = {}) {
  const id = text(orderId);
  if (id === null) throw new TypeError('projectOrderRunRows requires a non-blank orderId string');

  const root = path.resolve(projectDir);
  const namesFor = runNamesFor(root);
  const statusByDir = new Map();
  const selected = [];
  for (const { name } of listRunDirectories(root)) {
    const dir = path.join(root, name);
    const names = namesFor(name);
    const publication = readPublishedSettlement(dir, names);
    const statusFile = path.join(dir, 'status.json');
    let statusFact = publication.kind === 'valid' ? null : readRecordFact(statusFile);
    const recordedId = rowAttemptOrderId(statusFact?.value, publication);
    // OW-098 D13 exposes unknown membership as an ordinary row so stdout readers can stop.
    if (recordedId === id || recordedId === null) {
      statusFact ??= readRecordFact(statusFile);
      statusByDir.set(dir, statusFact.value ?? null);
      selected.push({ name, dir, names, statusFact, publication });
    }
  }
  const livePaths = liveRunPaths(() => liveRunsAmong(statusByDir.keys(), { ...options, statusByDir }));
  return selected.map(({ name, dir, names, statusFact, publication }) =>
    projectRunRow(name, dir, livePaths, options, names, statusFact, publication));
}
