/** Builds a read-only prune plan from run inventory data and folder-name ages. */
import fs from 'node:fs';
import path from 'node:path';
import {
  inspectPurgeFootprint, listProjectRunDetails, listProjectNames, projectDirectory, recursiveSize,
} from './runs-inventory.mjs';
import { parseOlderThan } from './prune-args.mjs';
import { runsRoot } from '../src/home/lib/runner/runs-root.mjs';

export const PROJECT_PURGE_REFUSAL = 'Whole-project purge is disabled because a run can register during deletion and be deleted with the project.';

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

function gentleRunPlan(project, run, retention) {
  const files = fileDetails(run.path, retention);
  if (!files.length) return {};
  // OW-098 7.4i keeps all transport evidence for an attempt until settlement is final.
  const decision = retention.settlementCleanupProtection(run.path);
  if (decision.protected) {
    return { protected: { project, run: run.run, reason: decision.reason } };
  }
  return {
    action: {
      kind: 'run',
      strategy: 'gentle',
      project,
      run: run.run,
      path: run.path,
      files,
      targets: files.map((file) => file.path),
      bytes: sumBytes(files),
    },
  };
}

function purgeRefusal(target, protection) {
  const footprint = inspectPurgeFootprint(target, protection);
  const reasons = [];
  if (footprint.protected.length) {
    const [first] = footprint.protected;
    reasons.push(`${footprint.protected.length} protected attempt(s), first at "${first.path}" (${first.reason})`);
  }
  if (!footprint.complete) reasons.push(`unreadable path "${footprint.unreadable[0]}"`);
  return reasons.length ? { error: `llm-bridge prune: cannot purge "${target}": ${reasons.join('; ')}` } : null;
}

function runPurgeAction(project, run) {
  const runDir = run.path;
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

function projectPurgeAction(projectDir, project, runs) {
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

function broadProjectPlan(root, project, args, age, now, home, snapshot) {
  const all = listProjectRunDetails(root, project, home.judge, snapshot);
  if (all === null) return { error: `llm-bridge prune: unknown project "${project}"` };
  // A run that may still be alive is never a prune target. Its events.jsonl is the verdict being
  // written. Deleting it ends the run with "artifacts disagree" over work that was actually done,
  // the loss Plan_15 and Plan_16 removed. The installed judge probes the pid for liveness because
  // status.json still says "running" for an abandoned run, exactly the kind worth cleaning up.
  // OW-098 D4 widens "live" to "may be alive" through the judge's keep decision.
  const kept = all.filter((run) => run.keep !== false);
  if (args.purge && kept.length) {
    const state = kept.every((run) => run.live === true) ? 'still going' : 'still going or may still be alive';
    return {
      actions: [],
      note: `${kept.length} run(s) in "${project}" are ${state}; a project purge would delete a run that is writing right now`,
    };
  }
  const runs = all.filter((run) => run.keep === false);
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
    const target = path.join(root, project);
    const refusal = purgeRefusal(target, home.retention.settlementCleanupProtection);
    if (refusal) return refusal;
    return { actions: [projectPurgeAction(target, project, runs)] };
  }
  const actions = [];
  const protectedRuns = [];
  for (const run of selected) {
    const result = gentleRunPlan(project, run, home.retention);
    if (result.action) actions.push(result.action);
    if (result.protected) protectedRuns.push(result.protected);
  }
  return { actions, protected: protectedRuns };
}

function namedRunPlan(root, project, runName, args, age, now, home, snapshot) {
  const runs = listProjectRunDetails(root, project, home.judge, snapshot);
  if (runs === null) return { error: `llm-bridge prune: unknown project "${project}"` };
  const run = runs.find((entry) => entry.run === runName);
  if (!run) return { error: `llm-bridge prune: unknown run "${runName}" in project "${project}"` };
  if (run.keep !== false) {
    return {
      error: run.live === true
        ? `llm-bridge prune: run "${runName}" is still going; its events.jsonl is the verdict being written`
        : `llm-bridge prune: run "${runName}" may still be alive; stop it or wait before pruning`,
    };
  }
  if (age && !home.retention.runIsOlderThan(run.run, age, now)) return { actions: [] };
  if (args.purge) {
    const refusal = purgeRefusal(run.path, home.retention.settlementCleanupProtection);
    if (refusal) return refusal;
    return { actions: [runPurgeAction(project, run)] };
  }
  const { action, protected: protectedRun } = gentleRunPlan(project, run, home.retention);
  if (protectedRun) {
    return {
      error: `llm-bridge prune: run "${runName}" in project "${project}" is protected (${protectedRun.reason}); its settlement is not final yet`,
    };
  }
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
  if (typeof home.retention.settlementCleanupProtection !== 'function') {
    throw new TypeError('options.home.retention.settlementCleanupProtection must be a function');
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
  if (scope === 'run' && !safeFolderName(args.runName)) {
    return { error: 'llm-bridge prune: a bare run folder name is required' };
  }
  const projects = args.allProjects ? listProjectNames(root) : [args.projectName];
  if (!args.allProjects && projectDirectory(root, args.projectName) === null) {
    return { error: `llm-bridge prune: unknown project "${args.projectName}"` };
  }
  if (scope === 'project' && args.purge) {
    return {
      error: `llm-bridge prune: ${PROJECT_PURGE_REFUSAL} `
        + 'Use llm-bridge prune <project> <run> --purge for one eligible run or llm-bridge prune <project> for gentle cleanup.',
    };
  }
  if (typeof home.judge.createPruneSnapshot !== 'function') {
    throw new TypeError('options.home.judge.createPruneSnapshot is required. Run llm-bridge update.');
  }
  const snapshot = home.judge.createPruneSnapshot(projects.map((project) => path.join(root, project)));
  if (typeof snapshot?.probe !== 'function' || typeof snapshot?.matches !== 'function'
      || typeof snapshot?.recheckRun !== 'function') {
    throw new TypeError('The run-row judge returned an invalid prune snapshot. Run llm-bridge update.');
  }
  let actions = [];
  let note = null;
  let protectedRuns = [];
  if (args.allProjects) {
    for (const project of projects) {
      const result = broadProjectPlan(root, project, { ...args, purge: false }, age, now, home, snapshot);
      if (result.error) return result;
      actions.push(...result.actions);
      protectedRuns.push(...result.protected);
    }
  } else if (args.runName) {
    const result = namedRunPlan(root, args.projectName, args.runName, args, age, now, home, snapshot);
    if (result.error) return result;
    actions = result.actions;
  } else {
    const result = broadProjectPlan(root, args.projectName, args, age, now, home, snapshot);
    if (result.error) return result;
    actions = result.actions;
    note = result.note ?? null;
    protectedRuns = result.protected ?? [];
  }

  const plan = {
    root,
    scope,
    strategy: args.purge ? 'purge' : 'gentle',
    project: args.projectName || null,
    run: args.runName || null,
    olderThan: age,
    actions,
    note,
    bytes: sumBytes(actions),
    ...(protectedRuns.length ? { protected: protectedRuns } : {}),
  };
  return Object.defineProperty(plan, 'pruneSnapshot', { value: snapshot });
}
