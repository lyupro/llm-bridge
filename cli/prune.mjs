/** Confirms, executes, and reports the destructive actions in a prune plan. */
import fs from 'node:fs';
import { loadHomeRetention, loadHomeRetentionConfig } from './home-retention.mjs';
import { loadHomeRunRows } from './home-run-rows.mjs';
import { inspectSegments } from './link-segments.mjs';
import { parsePruneArgs } from './prune-args.mjs';
import { preparePruneLiveCatalog } from './prune-live-catalog.mjs';
import { PROJECT_PURGE_REFUSAL, needsHomeRetentionAge, prunePlan } from './prune-plan.mjs';
import { inspectPurgeFootprint, listProjectRunDetails, recursiveSize } from './runs-inventory.mjs';
import { askYesNo, isInteractive } from './terminal-question.mjs';

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return 'unknown';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function ageText(olderThan) {
  if (!olderThan) return null;
  return olderThan.kind === 'date' ? olderThan.date : `${olderThan.amount}${olderThan.unit}`;
}

function commandText(args) {
  const scope = args.allProjects
    ? '--all-projects'
    : [args.projectName, args.runName].filter(Boolean).join(' ');
  const flags = [];
  if (args.purge) flags.push('--purge');
  if (args.olderThanExplicit) flags.push('--older-than', ageText(args.olderThan));
  flags.push('-f');
  return ['llm-bridge prune', scope, ...flags].join(' ');
}

function actionPayload(action) {
  return {
    kind: action.kind,
    strategy: action.strategy,
    project: action.project,
    run: action.run,
    targets: action.targets,
    bytes: action.bytes,
  };
}

function basePayload(plan) {
  return {
    scope: plan.scope,
    strategy: plan.strategy,
    project: plan.project,
    run: plan.run,
    olderThan: ageText(plan.olderThan),
    note: plan.note ?? null,
    actions: plan.actions.map(actionPayload),
    bytes: plan.bytes,
    ...(plan.protected?.length ? { protected: plan.protected } : {}),
  };
}

function appendProtectedLines(lines, protectedRuns) {
  for (const { project, run, reason } of protectedRuns ?? []) {
    lines.push(`Protected run ${run} in project ${project} (${reason}); its settlement is not final, so it was left alone.`);
  }
}

function planLines(plan, args) {
  const lines = [
    `Prune plan: ${plan.strategy} ${plan.scope}.`,
    plan.olderThan ? `Age filter: older than ${ageText(plan.olderThan)} (folder name date).` : 'Age filter: none.',
  ];
  for (const action of plan.actions) {
    for (const target of action.targets) lines.push(`Would remove ${target}`);
  }
  if (!plan.actions.length) {
    lines.push(plan.note ? `Nothing would be removed: ${plan.note}.` : 'Nothing would be removed.');
  }
  appendProtectedLines(lines, plan.protected);
  lines.push(`Space to free: ${formatBytes(plan.bytes)}.`);
  lines.push('Nothing was deleted.');
  lines.push(`To execute: ${commandText(args)}`);
  return lines.join('\n');
}

function reportLines(payload, status) {
  const lines = [
    status === 'completed'
      ? 'Prune completed.'
      : status === 'cancelled'
        ? 'Prune cancelled; no files were deleted.'
        : 'Prune failed.',
  ];
  if (payload.removed.length) {
    lines.push('Removed:');
    for (const target of payload.removed) lines.push(`  ${target}`);
  } else {
    lines.push('Removed: nothing.');
  }
  appendProtectedLines(lines, payload.protected);
  lines.push(`Space freed: ${formatBytes(payload.bytesFreed)}.`);
  if (payload.failed?.length) {
    lines.push('Failed:');
    for (const failure of payload.failed) lines.push(`  ${failure.target}: ${failure.error}`);
  }
  return lines.join('\n');
}

function output(value, json) {
  return json ? JSON.stringify(value, null, 2) : value.error || reportLines(value, value.status);
}

function result(exitCode, text) {
  return { exitCode, output: text };
}

function currentTargetBytes(target, strategy) {
  if (strategy === 'purge') {
    // The inventory's recursive measurement is the same accounting used by projects and keeps
    // the report honest when a purge contains nested files.
    return recursiveSize(target);
  }
  try {
    return fs.lstatSync(target).size;
  } catch {
    return null;
  }
}

async function confirmAll(plan, args, options) {
  for (const action of plan.actions) {
    const question = action.strategy === 'purge'
      ? `Delete folder ${action.path}?`
      : `Delete archived transport from ${action.project}/${action.run}?\n  ${action.targets.join('\n  ')}`;
    let outcome;
    try {
      const prompt = options.prompt;
      outcome = await askYesNo(question, {
        ...options,
        prompt: prompt ? (text) => prompt(text, action, options) : undefined,
      });
    } catch (err) {
      return { error: `llm-bridge prune: confirmation failed: ${err.message}` };
    }
    if (outcome !== 'yes') return { declined: true };
  }
  return { declined: false };
}

function bytesAfterRemoval(values) {
  return values.every((value) => Number.isFinite(value))
    ? values.reduce((sum, value) => sum + value, 0)
    : null;
}

function inspectionError(target, root) {
  // Use the shared top-down check because the old leaf-up walk inspected descendants
  // under a link, and its catch treated every lstat error as a clear path.
  const inspection = inspectSegments(target, root);
  if (inspection.kind === 'outside') return 'target is outside the configured runs root';
  if (inspection.kind === 'link') return `refusing to delete through a link: ${inspection.at}`;
  if (inspection.kind === 'error') {
    return `cannot inspect ${inspection.at} (${inspection.code}); nothing deleted`;
  }
  return null;
}

function recheckError(action, root, judge) {
  try {
    const rows = listProjectRunDetails(root, action.project, judge);
    if (action.kind === 'run') {
      const run = rows?.find((row) => row.run === action.run);
      if (run && run.keep !== true) return null;
    } else if (rows && rows.every((row) => row.keep !== true && action.runs.includes(row.run))) {
      return null;
    }
  } catch {
    // A failed inventory read cannot establish that deletion is safe.
  }
  return action.kind === 'run'
    ? 'run may still be alive or could not be re-checked; nothing deleted'
    : 'project has a run that may still be alive or could not be re-checked; nothing deleted';
}

function protectionError(action, retention) {
  if (action.strategy === 'purge') {
    const footprint = inspectPurgeFootprint(action.path, retention.settlementCleanupProtection);
    const [first] = footprint.protected;
    if (first) {
      return `${footprint.protected.length} protected attempt(s), first at "${first.path}" (${first.reason}); nothing deleted`;
    }
    return footprint.complete ? null : `unreadable path "${footprint.unreadable[0]}"; nothing deleted`;
  }

  try {
    const decision = retention.settlementCleanupProtection(action.path);
    return decision.protected ? `attempt became protected (${decision.reason}); nothing deleted` : null;
  } catch {
    return 'attempt became protected (uninspectable); nothing deleted';
  }
}

export async function execute(plan, home, homeRoot) {
  const catalog = plan.actions.length ? await preparePruneLiveCatalog(plan.root, homeRoot) : {};
  const removed = [];
  const sizes = [];
  const failed = [];
  for (const action of plan.actions) {
    const projectPurge = action.kind === 'project' && action.strategy === 'purge';
    // Guard the action path before reading the inventory, then guard each target before deleting it.
    // OW-098 7.4i requires a fresh settlement decision because confirmation can outlast the plan.
    const actionError = catalog.error
      || (projectPurge ? PROJECT_PURGE_REFUSAL : null)
      || inspectionError(action.path, plan.root)
      || recheckError(action, plan.root, home.judge)
      || protectionError(action, home.retention)
      || catalog.checkAction?.(action);
    if (actionError) {
      for (const target of action.targets) failed.push({ target, error: actionError });
      continue;
    }
    for (const target of action.targets) {
      const error = inspectionError(target, plan.root);
      if (error) {
        failed.push({ target, error });
        continue;
      }
      // `missing` goes on: rmSync reports the vanished target honestly, as it always did.
      const bytes = currentTargetBytes(target, action.strategy);
      try {
        fs.rmSync(target, { recursive: action.strategy === 'purge', force: false });
        removed.push(target);
        sizes.push(bytes);
      } catch (err) {
        failed.push({ target, error: err.message });
      }
    }
  }
  const payload = {
    ...basePayload(plan),
    status: failed.length ? 'failed' : 'completed',
    removed,
    bytesFreed: bytesAfterRemoval(sizes),
    failed,
  };
  return { payload, exitCode: failed.length ? 1 : 0 };
}

/** Runs prune with force, TTY, and confirmation guards around the shared read-only plan. */
export async function prune(argv = [], options = {}) {
  const args = parsePruneArgs(argv);
  if (args.error) {
    const payload = { status: 'error', error: args.error };
    return result(2, argv.includes('--json') ? output(payload, true) : payload.error);
  }

  const fail = (error) => result(1, output({ status: 'error', error }, args.json));
  let { home } = options;
  let plan;
  try {
    if (home === undefined) {
      const judge = await loadHomeRunRows('prune', { homeRoot: options.homeRoot });
      if ('error' in judge) return fail(judge.error);
      const retention = await loadHomeRetention('prune', { homeRoot: options.homeRoot });
      if ('error' in retention) return fail(retention.error);
      home = { judge: judge.judge, retention: retention.retention };
      if (needsHomeRetentionAge(args)) {
        const config = await loadHomeRetentionConfig('prune', retention.root);
        if ('error' in config) return fail(config.error);
        home.retentionConfig = config.retentionConfig;
      }
    }
    plan = prunePlan(args, { ...options, home });
  } catch (error) {
    return fail(String(error?.message || error).replace(/[\r\n]+/g, ' '));
  }
  if (plan.error) {
    return fail(plan.error);
  }
  if (!args.force) {
    return result(0, args.json
      ? JSON.stringify({ status: 'plan', ...basePayload(plan), command: commandText(args) }, null, 2)
      : planLines(plan, args));
  }
  if (!plan.actions.length) {
    const payload = { status: 'completed', ...basePayload(plan), removed: [], bytesFreed: 0, failed: [] };
    return result(0, output(payload, args.json));
  }
  if (!isInteractive(options)) {
    const message = 'No TTY: refusing deletion because deletion is an operator action; no files were changed.';
    const payload = { status: 'refused', ...basePayload(plan), error: message, removed: [], bytesFreed: 0 };
    return result(1, output(payload, args.json));
  }

  const confirmation = await confirmAll(plan, args, options);
  if (confirmation.error) {
    const payload = { status: 'error', ...basePayload(plan), error: confirmation.error, removed: [], bytesFreed: 0 };
    return result(1, output(payload, args.json));
  }
  if (confirmation.declined) {
    const payload = { status: 'cancelled', ...basePayload(plan), removed: [], bytesFreed: 0 };
    return result(1, output(payload, args.json));
  }

  const executed = await execute(plan, home, options.homeRoot);
  return result(executed.exitCode, args.json
    ? output(executed.payload, true)
    : reportLines(executed.payload, executed.payload.status));
}
