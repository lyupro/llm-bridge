/**
 * Refusals that must not touch the tree, decided before a run is registered. On 2026-09-19,
 * a busy-tree refusal left its own folder in the live writer's witness. This boundary knows
 * only the project runs root and existing holders, never the prospective run's directory.
 */
import path from 'node:path';
import { checkAdvice } from '../advice-check.mjs';
import { advisorTaskRefusal } from '../meta/advisor-task.mjs';
import { unavailableRows } from '../meta/unavailable-rows.mjs';
import { activeRunDetails, readJson } from '../write-meta.mjs';
import { probeCodexAvailability } from './codex-availability.mjs';
import { agentRole } from '../agents.mjs';
import { die } from './args.mjs';
import { EXIT } from './exit-codes.mjs';
import { orderInputName } from '../order-schema.mjs';
import { retiredPathRefusal, runsRootResolution } from './runs-root.mjs';
import { orderRuleMessage } from '../order-rules.mjs';
import { orderDiagnosticMessage } from '../order-diagnostics.mjs';
import { RECORDED_STATUS } from './recorded-statuses.mjs';

/** Plan_60 D2: only conclusive evidence says UNAVAILABLE; a PATH miss is inconclusive (Plan_78 D5). */
export async function codexAvailabilityRefusal({ probe = probeCodexAvailability } = {}) {
  const result = await probe();
  if (result.state === 'available') return { available: true, codex: result.codex };
  const unavailable = result.state === 'logged-out';
  const rows = unavailable ? unavailableRows(result.detail) : [orderDiagnosticMessage(
    result.pathMiss === true ? 'codex-readiness-unconfirmed' : 'codex-unavailable', { detail: result.detail },
  )];
  return {
    available: false,
    unavailable,
    action: unavailable ? 'unavailable' : result.pathMiss === true ? 'readiness-unconfirmed' : 'availability-unconfirmed',
    text: [...rows, orderDiagnosticMessage('run-not-created')].join('\n'),
  };
}

/** Plan_59 D5/D6: settle design authority before any probe can spend quota. */
export function taskPreflight({ agent, taskText, header, resolution = runsRootResolution() }) {
  const freeRefusal = (reason) => ({
    refusal: [reason, orderDiagnosticMessage('run-not-created')].join('\n'),
  });
  if (agent === 'codex-advisor') {
    const reason = header?.grant?.kind === 'resume' ? null : advisorTaskRefusal(taskText);
    return reason ? freeRefusal(reason) : { refusal: null };
  }
  if (agent !== 'codex-build') return { refusal: null };
  const advice = header.advice;
  const checked = checkAdvice(advice, { resolution });
  if (checked.ok === true) return { refusal: null, advice };
  if (checked.reason === 'retired-root') {
    return freeRefusal(retiredPathRefusal(advice, resolution));
  }
  // Plan_59 D6: missing or unreadable evidence cannot authorize a construction.
  return freeRefusal(orderRuleMessage('build-advice-required'));
}

/** Plan_59 D14: an advice pass may continue only a completed, successful advisor scope run. */
export function scopeRunRefusal({ agent, phase, runsRoot, grantRun }) {
  if (agent !== 'codex-advisor' || phase !== 'advise') return null;
  let meta;
  try {
    meta = readJson(path.join(runsRoot, grantRun, 'meta.json'));
  } catch {
    meta = null;
  }
  const failed = [
    meta?.agent === 'codex-advisor' ? null : orderRuleMessage('advise-scope-run-required', { violation: 'agent' }),
    meta?.phase === 'scope' ? null : orderRuleMessage('advise-scope-run-required', { violation: 'phase' }),
    meta?.status === RECORDED_STATUS.OK ? null : orderRuleMessage('advise-scope-run-required', { violation: 'status' }),
  ].filter(Boolean);
  if (!failed.length) return null;
  return [orderRuleMessage('advise-scope-run-required', {
    violation: 'meta', failed: failed.join(', '),
  }), orderDiagnosticMessage('run-not-created')].join(' ');
}

/** D2: phase mistakes must refuse before even the sandbox probe can spend quota. */
export function resolveRunPhase({ agent, phase, continue: isContinue }, budgets) {
  const decision = runPhaseDecision({ agent, phase, continue: isContinue }, budgets);
  const { refusal } = decision;
  if (refusal) die(refusal.text, { action: refusal.action, exit: refusal.exit });
  return decision.phase;
}

export function runPhaseDecision({ agent, phase, continue: isContinue }, budgets) {
  // Plan_59 D7: phase 2 must retain the scope run's predictions before quota is spent.
  if (agent === 'codex-advisor' && phase === 'advise' && !isContinue) {
    const text = [orderRuleMessage('advisor-advise-continuation', {
      phaseLabel: orderInputName('phase'), continueLabel: orderInputName('continue'),
    }), orderDiagnosticMessage('run-not-created')].join(' ');
    return { refusal: { text, action: 'grant-decision', exit: EXIT.USAGE } };
  }
  const phases = budgets[agentRole(agent)];
  const names = Object.keys(phases);
  if (phase === undefined && names.length === 1 && names[0] === 'default') return { phase: names[0] };
  if (phase !== undefined && Object.hasOwn(phases, phase)) return { phase };
  const text = [orderRuleMessage('run-phase-required', {
    violation: phase === undefined ? 'missing' : 'undeclared', phaseLabel: orderInputName('phase'), phase, agent, names,
  }), orderDiagnosticMessage('run-not-created')].join(' ');
  return { refusal: { text, action: 'usage', exit: EXIT.USAGE } };
}

export function preflightRefusal({ agent, projectRunsRoot, repoRoot }) {
  // Two writing runs share one tree: the second snapshot would include the first one's edits.
  const busy = agent === 'codex-build' ? activeRunDetails(projectRunsRoot, repoRoot) : null;
  if (busy) {
    return [orderRuleMessage('writing-run-exclusive', {
      run: busy.run, activePath: path.join(projectRunsRoot, busy.run), identity: busy.identity,
    }), orderDiagnosticMessage('run-not-created')].join('\n');
  }

  return null;
}
