/** Checks free launch refusals and assembles the prospective snapshot without registering a run (Plan_85 A2c0c). */
import path from 'node:path';
import { orderDiagnosticMessage } from '../order-diagnostics.mjs';
import { orderLabelReason, orderRuleMessage } from '../order-rules.mjs';
import { orderInputName } from '../order-schema.mjs';
import { runProfile } from './codex-args.mjs';
import { renderConventions } from './conventions.mjs';
import { EXIT } from './exit-codes.mjs';
import { git } from './git-state.mjs';
import { prepareGitRead } from './launch-git-read.mjs';
import { buildLaunchSnapshot } from './launch-snapshot.mjs';
import { runDirPath } from './launcher.mjs';
import { passDecision } from './pass-gate.mjs';
import { preflightRefusal, runPhaseDecision, taskPreflight } from './preflight.mjs';
import { resolveProjectRunsDir } from './project-dir.mjs';
import { resumeSituationKind } from './resume-launch.mjs';
import { staleOverrideRefusal } from './runs-root.mjs';
import { validateNewScope, validateScope } from './scope-check.mjs';
import { settleTaskDocument } from './task-input.mjs';

function freezeRefusal(result) {
  Object.freeze(result.refusal);
  return Object.freeze(result);
}

// Each refusal object names its action literally: die-action-guard checks every `refusal: {` site.
function refuseScope({ label, pattern, reason, action }) {
  const text = [orderLabelReason(orderInputName(label), orderRuleMessage('scope-pattern-refusal', {
    pattern, reason, action,
  })), orderDiagnosticMessage('run-not-created')].join(' ');
  return freezeRefusal({ refusal: { text, action: 'usage', exit: EXIT.USAGE } });
}

function stamp(now) {
  const instant = typeof now === 'function' ? now() : now;
  const date = new Date(instant);
  if (instant == null || !Number.isFinite(date.getTime())) throw new TypeError('Launch preparation requires a valid now.');
  const pad = (number) => String(number).padStart(2, '0');
  return [
    [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-'),
    [pad(date.getHours()), pad(date.getMinutes()), pad(date.getSeconds())].join(''),
  ].join('_');
}

/**
 * The caller supplies parsed opts and the values from readRunEnvDecision(), with cleanEnv as isolationFlags.
 * attachAt returns null to proceed or supplies the refusal for an existing run.
 */
export async function prepareLaunch({
  opts: inputOpts, document, cwd, runEnv, isolationFlags, resolution, now, platform, recoveryBrake, attachAt,
}) {
  if (!path.isAbsolute(cwd)) throw new TypeError('Launch preparation requires an absolute cwd.');
  if (!resolution || typeof attachAt !== 'function') {
    throw new TypeError('Launch preparation requires a runs-root resolution and an attachAt callback.');
  }
  const opts = { ...inputOpts };
  if (opts['task-file'] != null) opts['task-file'] = path.resolve(cwd, opts['task-file']);
  // Evaluation keeps the parsed header separate from the task body.
  const taskDocument = document.taskDocument ? { ...document.taskDocument, header: document.parsed } : document;
  const taskDecision = settleTaskDocument({ opts, document: taskDocument });
  if (taskDecision.refusal) return freezeRefusal(taskDecision);
  const { task: taskText, header, settled } = taskDecision;
  Object.assign(opts, settled);

  const phaseDecision = runPhaseDecision(opts, runEnv.budgets);
  if (phaseDecision.refusal) return freezeRefusal(phaseDecision);
  opts.phase = phaseDecision.phase;

  const taskGate = taskPreflight({ agent: opts.agent, taskText, header, resolution });
  if (taskGate.refusal) {
    return freezeRefusal({ refusal: { text: taskGate.refusal, action: 'usage', exit: EXIT.FAIL } });
  }

  const topLevel = git(opts.repo, ['rev-parse', '--show-toplevel']);
  const isGitRepo = topLevel.status === 0;
  const repoRoot = isGitRepo ? topLevel.stdout.trim() : opts.repo;
  const scope = validateScope(repoRoot, opts.scopePatterns, opts.scopeNewPatterns);
  if (scope) return refuseScope(scope);

  const stale = staleOverrideRefusal(resolution);
  if (stale) {
    const text = [stale, orderDiagnosticMessage('run-not-created')].join('\n');
    return freezeRefusal({ refusal: { text, action: 'runs-root-retired', exit: EXIT.FAIL } });
  }

  const projectRunsRoot = resolveProjectRunsDir(resolution.root, repoRoot, { create: false }).dir;
  const gate = await passDecision({ opts, taskText, header, projectRunsRoot, repoRoot, attachAt });
  if (gate.refusal) return freezeRefusal(gate);
  if ('exitCode' in gate) {
    // The pass gate uses the same slot for the CLI's exit code and the hook's refusal.
    const attachment = gate.exitCode;
    return freezeRefusal('refusal' in attachment ? attachment : { refusal: attachment });
  }
  const { continuationGrant, retryOf, resumedFrom, advisorTask, arbiterInput, resumeInputs } = gate;
  if (!continuationGrant && !retryOf && !resumedFrom) {
    const newScope = validateNewScope(repoRoot, opts.scopeNewPatterns);
    if (newScope) return refuseScope(newScope);
  }

  // D32: the same place as the launcher, after the pass gate and before the preflight.
  const preparedGitRead = prepareGitRead({ opts, repoRoot, resumedFrom, advisorTask, arbiterInput });
  if (preparedGitRead.refusal) return freezeRefusal(preparedGitRead);
  const { reviewScope, gitReadGrant } = preparedGitRead;

  const preflight = preflightRefusal({ agent: opts.agent, projectRunsRoot, repoRoot });
  if (preflight) return freezeRefusal({ refusal: { text: preflight, action: 'run-in-progress', exit: EXIT.FAIL } });

  if (runProfile({ ...opts, models: opts.models || runEnv.models }).family) {
    const text = 'Model-family roles cannot be launched through the Codex host until OW-094 B5 provides the shared resolver.';
    return freezeRefusal({ refusal: { text, action: 'usage', exit: EXIT.USAGE } });
  }

  const runDir = runDirPath(projectRunsRoot, opts.slug, stamp(now));
  const situationKind = resumedFrom ? resumeSituationKind(path.join(projectRunsRoot, resumedFrom)) : undefined;
  const conventions = resumedFrom ? '' : renderConventions(repoRoot);
  const snapshot = buildLaunchSnapshot({
    opts, taskText, repoRoot, isGitRepo, runDir, advisorTask, arbiterInput, resumedFrom, resumeInputs, situationKind,
    isolationFlags, runEnv, recoveryBrake, platform, reviewScope, conventions,
  });
  return Object.freeze({ snapshot, runDir, header, ...gate, gitReadGrant });
}
