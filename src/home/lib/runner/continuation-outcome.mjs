/**
 * Owns the last run's outcome for chain grant decisions and hints.
 */
import path from 'node:path';
import { format } from 'node:util';
import { readJson } from '../write-meta.mjs';
import { finishedCapacitySilence } from '../meta/capacity-silence.mjs';
import { recoverySuccessor } from '../meta/recovery-successor.mjs';
import { orderRuleMessage } from '../order-rules.mjs';
import { GRANT_POLICY, RECORDED_STATUS_NAMES, grantPolicyOf, isRecordedStatus, recordedStatus } from './recorded-statuses.mjs';

// One comparison of run names for the grant gate and for attach, so a repeat and a grant can never
// disagree about whether two spellings name the same folder.
export const sameRun = (runsRootPath, left, right) => {
  const a = path.resolve(runsRootPath, left);
  const b = path.resolve(runsRootPath, right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
};

// The 2026-08-10_220535_plan25-2-install-table-two-roots incident showed that a refusal must
// carry the repair line; otherwise a typo forces an unnecessary directory listing and retry.
export function lastRunOutcome(runsRootPath, chain) {
  const run = chain[chain.length - 1];
  if (!run) return null;
  const runDir = path.join(runsRootPath, run);
  const status = readJson(path.join(runDir, 'status.json')) || {};
  const meta = readJson(path.join(runDir, 'meta.json')) || {};
  const capacitySilence = finishedCapacitySilence(runDir, meta);
  const outcomeStatus = String(meta.status ?? status.status ?? status.state ?? 'unknown').trim() || 'unknown';
  const outcomeReason = String(capacitySilence?.reason ?? meta.reason ?? status.reason ?? 'reason not recorded').trim()
    || 'reason not recorded';
  return { run, status: outcomeStatus, reason: outcomeReason, verdict: meta.status, orderId: status.order_id, capacitySilence };
}

function continueLine(last, grantReason) {
  const reason = String(grantReason ?? last.reason).trim() || last.reason;
  return orderRuleMessage('ready-grant-line', { variant: 'continue', run: last.run, reason });
}

const grantPolicyHandlers = {
  [GRANT_POLICY.NEXT_PASS]: continueLine,
  [GRANT_POLICY.REPAIR](last, grantReason) {
    const continuation = continueLine(last, grantReason);
    const orderId = String(last.orderId ?? '').trim();
    // Plan_75 D1: the TradeForge failed advise spent its continuation, so show the same-pass repair.
    // A run without order_id cannot be retried (retryRefusal step d), so it gets no retry line.
    if (!orderId) return continuation;
    return [continuation, orderRuleMessage('ready-grant-line', {
      variant: 'retry', run: last.run, reason: last.reason, orderId,
    })].join(' ');
  },
  [GRANT_POLICY.CAPACITY_RETRY](last) {
    const orderId = String(last.orderId ?? '').trim();
    return orderRuleMessage('ready-grant-line', {
      variant: orderId ? 'capacity' : 'none', run: last.run, orderId,
    });
  },
  [GRANT_POLICY.HANDOFF](last) {
    const { stopBlocker } = recordedStatus(last.verdict);
    return orderRuleMessage('ready-grant-line', { variant: `handoff-${stopBlocker}`, run: last.run });
  },
};

const grantPolicies = Object.values(GRANT_POLICY);
// These diagnostics describe configuration errors at import, before any refusal is built.
const grantPolicyDiagnostic = 'ready grant lines: %s handler for grant policy "%s"';
for (const policy of grantPolicies) {
  if (!Object.hasOwn(grantPolicyHandlers, policy) || typeof grantPolicyHandlers[policy] !== 'function') {
    throw new Error(format(grantPolicyDiagnostic, 'missing', policy));
  }
}
for (const policy of Reflect.ownKeys(grantPolicyHandlers)) {
  if (!grantPolicies.includes(policy)) {
    throw new Error(format(grantPolicyDiagnostic, 'extra', String(policy)));
  }
}

// OW-098 D14: require wording at import so building a refusal can always explain a handoff.
for (const verdict of RECORDED_STATUS_NAMES) {
  if (grantPolicyOf(verdict) !== GRANT_POLICY.HANDOFF) continue;
  try {
    grantPolicyHandlers[GRANT_POLICY.HANDOFF]({ verdict, run: '<run>' });
  } catch (error) {
    throw new Error(format('ready grant lines: cannot render handoff for status "%s": %s', verdict, error.message));
  }
}

function readyGrantLinesFor(last, grantReason) {
  if (!last) return orderRuleMessage('ready-grant-line', { variant: 'none' });
  if (last.capacitySilence) return orderRuleMessage('ready-grant-line', { variant: 'capacity-then-silence' });
  if (last.verdict == null) return continueLine(last, grantReason);
  if (!isRecordedStatus(last.verdict)) {
    return orderRuleMessage('ready-grant-line', { variant: 'unrecognized', run: last.run });
  }
  return grantPolicyHandlers[grantPolicyOf(last.verdict)](last, grantReason);
}

export function readyGrantLines(runsRootPath, chain, grantReason) {
  return readyGrantLinesFor(lastRunOutcome(runsRootPath, chain), grantReason);
}

export function lastRunHints(runsRootPath, chain, grantReason) {
  const last = lastRunOutcome(runsRootPath, chain);
  const hint = last
    ? orderRuleMessage('grant-last-run-hint', {
      variant: 'last', run: last.run, status: last.status,
      reason: last.capacitySilence ? last.reason.replace(/\.$/u, '') : last.reason,
    })
    : orderRuleMessage('grant-last-run-hint', { variant: 'none' });
  return [hint, readyGrantLinesFor(last, grantReason)].join(' ');
}

// Plan_80 E18 O6c: explain only a validated automatic child that became the started chain's last run.
export function automaticSuccessorOf(runsRootPath, run, last) {
  const successor = recoverySuccessor(runsRootPath, run);
  return successor.state === 'valid' && successor.started && last &&
    sameRun(runsRootPath, successor.child, last) ? successor.child : null;
}
