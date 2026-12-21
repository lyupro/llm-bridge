/** Reads run-store directories into inventory data. Inspects the footprint of recursive purges. */
import fs from 'node:fs';
import path from 'node:path';
import { runsRoot } from '../src/home/lib/runner/runs-root.mjs';

function directoryEntries(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .sort((left, right) => left.name.localeCompare(right.name));
  } catch {
    return [];
  }
}

function measure(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return { bytes: null, complete: false };
  }
  if (!stat.isDirectory()) return { bytes: stat.isFile() ? stat.size : 0, complete: true };

  let entries;
  try {
    entries = fs.readdirSync(target, { withFileTypes: true });
  } catch {
    return { bytes: null, complete: false };
  }

  let bytes = 0;
  let complete = true;
  for (const entry of entries) {
    const child = measure(path.join(target, entry.name));
    if (child.bytes !== null) bytes += child.bytes;
    if (!child.complete) complete = false;
  }
  return { bytes: complete ? bytes : null, complete };
}

/** Measures every readable regular file beneath a path. */
export function recursiveSize(target) {
  return measure(target).bytes;
}

/** Checks every directory a recursive purge would reach without following links. */
export function inspectPurgeFootprint(target, protection, options = {}) {
  if (typeof protection !== 'function') throw new TypeError('protection must be a function');

  const filesystem = options.fs ?? {
    lstatSync: (entry) => fs.lstatSync(entry),
    readdirSync: (dir) => fs.readdirSync(dir),
  };
  // A trailing separator can make lstat resolve a directory link instead of inspecting the link.
  const targetPath = path.format(path.parse(target));
  const pending = [targetPath];
  const protectedPaths = [];
  const unreadable = [];
  while (pending.length > 0) {
    const entry = pending.pop();
    let stat;
    try {
      stat = filesystem.lstatSync(entry);
    } catch (error) {
      // OW-098 7.4i allows an absent target, but a lost child leaves the footprint incomplete.
      if (entry !== targetPath || error?.code !== 'ENOENT') unreadable.push(entry);
      continue;
    }
    if (!stat.isDirectory()) continue;

    try {
      const decision = protection(entry);
      if (decision.protected) {
        protectedPaths.push(Object.freeze({ path: entry, reason: decision.reason }));
      }
    } catch {
      protectedPaths.push(Object.freeze({ path: entry, reason: 'uninspectable' }));
    }

    let names;
    try {
      names = filesystem.readdirSync(entry);
    } catch {
      unreadable.push(entry);
      continue;
    }
    for (const name of names) pending.push(path.join(entry, name));
  }

  protectedPaths.sort((left, right) => {
    if (left.path === right.path) return 0;
    return left.path < right.path ? -1 : 1;
  });
  return Object.freeze({
    complete: unreadable.length === 0,
    protected: Object.freeze(protectedPaths),
    unreadable: Object.freeze(unreadable.sort()),
  });
}

const normalizeRoot = (value) => typeof value === 'string' && value.trim() ? value : runsRoot();

function requireJudge(judge) {
  if (typeof judge !== 'object' || typeof judge?.projectRunRows !== 'function') {
    throw new TypeError('judge.projectRunRows must be a function');
  }
  if (!Array.isArray(judge.RUN_ROW_KEYS)) {
    throw new TypeError('judge.RUN_ROW_KEYS must be an array');
  }
}

function timestampOrder(value) {
  const candidate = String(value).replace(
    /^(\d{4}-\d{2}-\d{2})_(\d{2})(\d{2})(\d{2})$/,
    '$1T$2:$3:$4',
  );
  const parsed = Date.parse(candidate);
  return Number.isNaN(parsed) ? candidate : parsed;
}

function newer(left, right) {
  if (!left) return right;
  if (!right) return left;
  const leftOrder = timestampOrder(left);
  const rightOrder = timestampOrder(right);
  if (typeof leftOrder === 'number' && typeof rightOrder === 'number') {
    return rightOrder > leftOrder ? right : left;
  }
  if (typeof leftOrder === 'number') return left;
  if (typeof rightOrder === 'number') return right;
  return rightOrder > leftOrder ? right : left;
}

function inventoryRunRows(projectDir, judge, options) {
  const entries = directoryEntries(projectDir);
  const rows = options.displayOnly || options.pruneSnapshot
    ? judge.projectRunRows(projectDir, options)
    : judge.projectRunRows(projectDir);
  const byName = new Map(rows.map((row) => [row.run, row]));
  // OW-098 D4 requires a row for every package-listed folder before it can appear in a prune plan.
  if (rows.length !== entries.length || byName.size !== rows.length
      || entries.some(({ name }) => !byName.has(name))) {
    throw new Error(`Project "${path.basename(projectDir)}" has ${entries.length} run folders and `
      + `${rows.length} judge rows with mismatched names. Run llm-bridge update.`);
  }
  return entries.map(({ name }) => byName.get(name));
}

function projectSummary(projectDir, judge) {
  const rows = inventoryRunRows(projectDir, judge, { displayOnly: true });
  // Sum what is known instead of blanking the column. One archived run without accounting used to
  // erase the total of every run beside it, which reads as "spent nothing" — the opposite of true.
  const counted = rows.filter((run) => run.tokens !== null);
  const latest = rows.reduce((current, run) => newer(current, run.timestamp), null);
  return {
    project: path.basename(projectDir),
    runs: rows.length,
    size: recursiveSize(projectDir),
    totalTokens: counted.length ? counted.reduce((sum, run) => sum + run.tokens, 0) : null,
    liveNow: rows.filter((run) => run.live === true).length,
    lastRun: latest,
  };
}

/** Resolves a project folder under a run store root, or null when the store lists no such project. */
export function projectDirectory(root, name) {
  return projectEntries(root)
    .find((entry) => entry.name === name)
    ? path.join(root, name)
    : null;
}

function projectEntries(root) {
  // Plan_77 B5b makes the moved store a git repository; its metadata is not a project.
  return directoryEntries(root).filter((entry) => entry.name !== '.git');
}

/** Lists project names without judging or measuring their runs. */
export function listProjectNames(root) {
  return projectEntries(root).map(({ name }) => name);
}

/** Lists one summary row per project directory. */
export function listProjects(runsRootPath, judge) {
  requireJudge(judge);
  const root = normalizeRoot(runsRootPath);
  return projectEntries(root).map((entry) => projectSummary(path.join(root, entry.name), judge));
}

function projectRunDetails(runsRootPath, projectName, judge, options) {
  requireJudge(judge);
  const root = normalizeRoot(runsRootPath);
  const projectDir = projectDirectory(root, projectName);
  if (projectDir === null) return null;
  return inventoryRunRows(projectDir, judge, options).map((row) => {
    const runPath = path.resolve(projectDir, row.run);
    // D10: the core names no run root, so each JSON row must carry its address.
    return { ...row, path: runPath, size: recursiveSize(runPath) };
  });
}

/** Lists the full judge rows with package paths and sizes, or null for an unknown project. */
export function listProjectRunDetails(runsRootPath, projectName, judge, pruneSnapshot) {
  return projectRunDetails(runsRootPath, projectName, judge, { pruneSnapshot });
}

/**
 * Lists public run rows in the judge's published key order, or null for an unknown project.
 * Liveness travels with the row because a caller must not re-derive it: an abandoned run also says
 * `running` in its status.json, and only the pid probe tells the two apart.
 */
export function listProjectRuns(runsRootPath, projectName, judge) {
  const details = projectRunDetails(runsRootPath, projectName, judge, { displayOnly: true });
  if (details === null) return null;
  return details.map((row) => Object.fromEntries(judge.RUN_ROW_KEYS.map((key) => [key, row[key]])));
}

/** Projects the installed home's order rows, including unknown membership under OW-098 D13. */
export function listProjectOrderRuns(runsRootPath, projectName, orderId, judge) {
  if (typeof judge?.projectOrderRunRows !== 'function') {
    throw new TypeError('The installed home lacks the order filter. Run llm-bridge update.');
  }
  const projectDir = projectDirectory(normalizeRoot(runsRootPath), projectName);
  if (projectDir === null) return null;

  return judge.projectOrderRunRows(projectDir, orderId, { displayOnly: true }).map((row) => {
    const runPath = path.resolve(projectDir, row.run);
    const details = { ...row, path: runPath, size: recursiveSize(runPath) };
    return Object.fromEntries(judge.RUN_ROW_KEYS.map((key) => [key, details[key]]));
  });
}
