/** Builds a read-only prune plan from run inventory data and folder-name ages. */
import fs from 'node:fs';
import path from 'node:path';
import { listProjectRunDetails, listProjects, recursiveSize } from './runs-inventory.mjs';
import { parseOlderThan } from './prune-args.mjs';
import { runsRoot } from '../src/home/lib/runner/runs-root.mjs';

function safeFolderName(value) {
  return typeof value === 'string'
    && value.trim()
    && value !== '.'
    && value !== '..'
    && !path.isAbsolute(value)
    && path.dirname(value) === '.';
}

function normalizeOlderThan(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    const parsed = parseOlderThan(value);
    return parsed.error ? null : parsed;
  }
  return value;
}

export function needsHomeRetentionAge(args) {
  return !args.purge && (args.allProjects || !args.runName)
    && !args.olderThanExplicit && !args.olderThan;
}

function fileDetails(runDir, retention) {
  return retention.TRANSPORT_FILES.flatMap((name) => {
    const target = path.join(runDir, name);
    try {
      const stat = fs.lstatSync(target);
      if (!stat.isFile()) return [];
      return [{ name, path: target, bytes: stat.size }];
    } catch {
      return [];
    }
  });
}

function sumBytes(items) {
  return items.every((item) => Number.isFinite(item.bytes))
    ? items.reduce((sum, item) => sum + item.bytes, 0)
    : null;
}

function gentleAction(root, project, run, retention) {
  const runDir = path.join(root, project, run.run);
  const files = fileDetails(runDir, retention);
  if (!files.length) return null;
  return {
    kind: 'run',
    strategy: 'gentle',
    project,
    run: run.run,
    path: runDir,
    files,
    targets: files.map((file) => file.path),
    bytes: sumBytes(files),
  };
}

function runPurgeAction(root, project, run) {
  const runDir = path.join(root, project, run.run);
  return {
    kind: 'run',
    strategy: 'purge',
    project,
    run: run.run,
    path: runDir,
    files: [],
    targets: [runDir],
    bytes: recursiveSize(runDir),
  };
}

function projectPurgeAction(root, project, runs) {
  const projectDir = path.join(root, project);
  return {
    kind: 'project',
    strategy: 'purge',
    project,
    run: null,
    path: projectDir,
    files: [],
    targets: [projectDir],
    bytes: recursiveSize(projectDir),
    runs: runs.map((run) => run.run),
  };
}

function selectedRuns(runs, olderThan, now, retention) {
  return olderThan ? runs.filter((run) => retention.runIsOlderThan(run.run, olderThan, now)) : runs;
}

function broadProjectPlan(root, project, args, age, now, home) {
  const all = listProjectRunDetails(root, project, home.judge);
  if (all === null) return { error: `llm-bridge prune: unknown project "${project}"` };
  // A run that may still be alive is never a prune target. Its events.jsonl is the verdict being
  // written. Deleting it ends the run with "artifacts disagree" over work that was actually done,
  // the loss Plan_15 and Plan_16 removed. The installed judge probes the pid for liveness because
  // status.json still says "running" for an abandoned run, exactly the kind worth cleaning up.
  // OW-098 D4 widens "live" to "may be alive" through the judge's keep decision.
  const kept = all.filter((run) => run.keep === true);
  if (args.purge && kept.length) {
    const state = kept.every((run) => run.live === true) ? 'still going' : 'still going or may still be alive';
    return {
      actions: [],
      note: `${kept.length} run(s) in "${project}" are ${state}; a project purge would delete a run that is writing right now`,
    };
  }
  const runs = all.filter((run) => run.keep !== true);
  const selected = selectedRuns(runs, age, now, home.retention);
  if (args.purge) {
    // A whole-project purge must not let a recent or undated run hide behind an old one. Saying
    // why matters as much as refusing: an empty plan without a reason reads as a broken command,
    // and the operator's next move is to try again harder.
    if (selected.length !== runs.length) {
      return {
        actions: [],
        note: `${runs.length - selected.length} of ${runs.length} runs in "${project}" are newer than the age filter, so the whole-project purge is refused; drop --older-than to purge the folder, or prune the old runs one by one`,
      };
    }
    return { actions: [projectPurgeAction(root, project, runs)] };
  }
  return {
    actions: selected.map((run) => gentleAction(root, project, run, home.retention)).filter(Boolean),
  };
}

function namedRunPlan(root, project, runName, args, age, now, home) {
  const runs = listProjectRunDetails(root, project, home.judge);
  if (runs === null) return { error: `llm-bridge prune: unknown project "${project}"` };
  const run = runs.find((entry) => entry.run === runName);
  if (!run) return { error: `llm-bridge prune: unknown run "${runName}" in project "${project}"` };
  if (run.keep === true) {
    return {
      error: run.live === true
        ? `llm-bridge prune: run "${runName}" is still going; its events.jsonl is the verdict being written`
        : `llm-bridge prune: run "${runName}" may still be alive; stop it or wait before pruning`,
    };
  }
  if (age && !home.retention.runIsOlderThan(run.run, age, now)) return { actions: [] };
  const action = args.purge
    ? runPurgeAction(root, project, run)
    : gentleAction(root, project, run, home.retention);
  return { actions: action ? [action] : [] };
}

/** Purely decides what prune would remove; it never writes or deletes a filesystem entry. */
export function prunePlan(args = {}, options) {
  const home = options?.home;
  if (!home) throw new TypeError('options.home is required');
  if (!home.judge) throw new TypeError('options.home.judge is required');
  if (!home.retention) throw new TypeError('options.home.retention is required');
  if (!Array.isArray(home.retention.TRANSPORT_FILES)) {
    throw new TypeError('options.home.retention.TRANSPORT_FILES must be an array');
  }
  if (typeof home.retention.runIsOlderThan !== 'function') {
    throw new TypeError('options.home.retention.runIsOlderThan must be a function');
  }
  if (!args.allProjects && !safeFolderName(args.projectName)) {
    return { error: 'llm-bridge prune: a bare project folder name is required' };
  }
  const scope = args.allProjects ? 'all-projects' : args.runName ? 'run' : 'project';
  let age = normalizeOlderThan(args.olderThan);
  if (needsHomeRetentionAge(args)) {
    const config = home.retentionConfig;
    if (config?.enabled === false) {
      return { error: 'llm-bridge prune: home retention is disabled. Pass --older-than for broad gentle cleanup.' };
    }
    if (config?.enabled !== true || !Number.isFinite(config.days) || config.days <= 0) {
      return { error: 'llm-bridge prune: broad gentle cleanup requires valid home retention.days or --older-than.' };
    }
    age = { kind: 'duration', amount: config.days, unit: 'd' };
  }
  if (scope !== 'run' && !args.purge && !age) {
    return { error: 'llm-bridge prune: broad gentle cleanup requires a valid --older-than.' };
  }

  const root = path.resolve(options.runsRootPath || args.runsRootPath || runsRoot());
  const now = options.now ?? Date.now();
  let actions = [];
  let note = null;
  if (args.allProjects) {
    for (const { project } of listProjects(root, home.judge)) {
      const result = broadProjectPlan(root, project, { ...args, purge: false }, age, now, home);
      if (result.error) return result;
      actions.push(...result.actions);
    }
  } else if (args.runName) {
    if (!safeFolderName(args.runName)) {
      return { error: 'llm-bridge prune: a bare run folder name is required' };
    }
    const result = namedRunPlan(root, args.projectName, args.runName, args, age, now, home);
    if (result.error) return result;
    actions = result.actions;
  } else {
    const result = broadProjectPlan(root, args.projectName, args, age, now, home);
    if (result.error) return result;
    actions = result.actions;
    note = result.note ?? null;
  }

  return {
    root,
    scope,
    strategy: args.purge ? 'purge' : 'gentle',
    project: args.projectName || null,
    run: args.runName || null,
    olderThan: age,
    actions,
    note,
    bytes: sumBytes(actions),
  };
}
