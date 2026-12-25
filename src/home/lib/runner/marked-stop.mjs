/** OW-098 D24 and 7.4h resolve a marked stop from the named attempt's records or gated close and repair outcomes. */
import path from 'node:path';
import { readJson } from '../meta/paths.mjs';
import { recoverySuccessor } from '../meta/recovery-successor.mjs';
import { INTENT_PROOF_KIND, readSettlementIntent } from '../meta/run-settlement-intent.mjs';
import { abandonedReason } from '../meta/run-state.mjs';
import { readTargetedProcessStarts, sealProcessStartListing } from '../process-start-listing.mjs';
import { tryAttemptGate } from './attempt-gate.mjs';
import { settleMarkedAttemptUnderGate } from './external-close.mjs';
import { git, worktreeSnapshot } from './git-state.mjs';
import { requestMarkedStopUnderGate, waitForMarkedStop } from './marked-stop-request.mjs';
import { recordedRunId } from './run-settlement-seal.mjs';
import { detectSettlementRepair, hasPendingIntent } from './settlement-repair.mjs';

function result(exitCode, output) {
  return { exitCode, output };
}

/** The stopped run's worktree as it stands now, or undefined when the repo is not a git one. */
export function treeOf(repo) {
  const root = String(repo ?? '').trim();
  if (!root) return undefined;
  if (git(root, ['rev-parse', '--show-toplevel']).status !== 0) return undefined;
  return worktreeSnapshot(root);
}

export function existingStopResult(runDir, status, meta = readJson(path.join(runDir, 'meta.json'))) {
  if (meta && typeof meta.status === 'string') {
    let output = `Run ${runDir} already has a verdict (${meta.status}); no changes made.`;
    const successor = recoverySuccessor(path.dirname(runDir), path.basename(runDir));
    if (successor.state === 'valid') {
      const childStatus = readJson(path.join(successor.childDir, 'status.json'));
      output += ` It was continued automatically in ${successor.childDir} (state: ${childStatus?.state || 'unknown'}); to stop that run, use llm-bridge stop ${successor.child}.`;
    }
    return result(0, output);
  }
  if (!status) return result(1, `Run ${runDir} has no readable status.json; it was not changed.`);
  if (status.state !== 'running') {
    return result(0, `Run ${runDir} is not marked running (state: ${status.state || 'unknown'}); no changes made.`);
  }
}

function closedStopResult(runDir, proof, replayed) {
  if (proof.kind === INTENT_PROOF_KIND.owner_stop_observed) {
    return result(0, 'Worker observed child exit; descendant termination unverified. Recorded FAIL verdict.');
  }
  const action = replayed ? 'completed the recorded close' : 'recorded';
  return result(0, `Stopped run ${runDir}: its owner had already exited; ${action} FAIL verdict.`);
}

function inspectStop(runDir, runId, waiting) {
  const { kind } = detectSettlementRepair(runDir);
  try {
    if (recordedRunId(runDir) !== runId) return { error: 'gate-mismatch' };
  } catch {
    return { error: 'gate-mismatch' };
  }
  const status = readJson(path.join(runDir, 'status.json'));
  // OW-098 7.4h treats an unfinished settlement as pending even when it already wrote a verdict.
  if (kind !== 'receipted' && kind !== 'none') return { status, pending: true, repairKind: kind };
  const meta = readJson(path.join(runDir, 'meta.json'));
  const hasVerdict = typeof meta?.status === 'string';
  const saved = hasVerdict ? readSettlementIntent(runDir) : null;
  try {
    // D24 requires replay before answering from a verdict written midway through settlement.
    if (hasPendingIntent(runDir)) return { status, pending: true };
  } catch (error) {
    return { error: error.message };
  }
  if (saved?.kind === 'present' && saved.value.runId === runId &&
      (waiting || saved.value.proof.kind === INTENT_PROOF_KIND.owner_stop_observed)) {
    return { answer: closedStopResult(runDir, saved.value.proof, true) };
  }
  // OW-149 D5: a poll without a verdict reads only the named attempt. A verdict ends the wait, and its
  // answer names a running continuation once, so stop never reads as if that work had ended too.
  return { status, answer: !waiting || hasVerdict ? existingStopResult(runDir, status, meta) : undefined };
}

function unresolvedStop(runDir, reason) {
  return result(1, `Run ${runDir} could not be stopped (${reason}); nothing was changed.`);
}

function renderRepairResult(runDir, { outcome, reason, stage, proof }) {
  switch (outcome) {
    case 'settled':
    case 'receipted':
    case 'already_receipted': {
      if (proof === INTENT_PROOF_KIND.owner_stop_observed || proof === INTENT_PROOF_KIND.owner_gone) {
        const saved = readSettlementIntent(runDir);
        const savedProof = saved.value?.proof;
        return closedStopResult(runDir, savedProof?.kind === proof ? savedProof : { kind: proof }, true);
      }
      const meta = readJson(path.join(runDir, 'meta.json'));
      const verdict = typeof meta?.status === 'string' ? meta.status : 'unknown';
      return result(0, `Run ${runDir} had an unfinished close; completed its settlement (verdict ${verdict}).`);
    }
    case 'deferred':
      if (reason === 'writer-alive') {
        return result(1, `Run ${runDir} is still being closed by its owner; nothing was changed. Try again shortly.`);
      }
      if (reason === 'writer-unverified') {
        return result(1, `Run ${runDir} has an unfinished close whose writer could not be verified; nothing was changed.`);
      }
      return unresolvedStop(runDir, reason);
    case 'refused': {
      if (reason === 'close-facts-missing') {
        const meta = readJson(path.join(runDir, 'meta.json'));
        return result(1, `Run ${runDir} has a verdict (${meta?.status}) but no close facts; its settlement cannot be completed and nothing was changed.`);
      }
      return unresolvedStop(runDir, stage === undefined ? reason : `${reason} at ${stage}`);
    }
  }
}

async function stopUnderGate(runDir, runId, { gateOptions, identityOptions, now, settleUnderGate }, waiting, initialRepairKind) {
  const gate = await tryAttemptGate({ ...gateOptions, runDir, runId, role: 'stop' });
  if (gate.busy) {
    if (waiting) return {};
    return { answer: result(1, `Run ${runDir} is being closed or stopped by another process; nothing was changed. Try again shortly.`) };
  }
  if (gate.unsupported) {
    if (waiting) return {};
    return { answer: result(1, `Run ${runDir} cannot be stopped on this host (attempt gate unavailable); nothing was changed.`) };
  }

  try {
    const { status, answer, error, repairKind } = inspectStop(runDir, runId, waiting);
    if (answer) return { answer };
    if (error) return waiting ? {} : { answer: unresolvedStop(runDir, error) };

    const settlement = await settleUnderGate(runDir, gate, {
      agent: status?.agent,
      reason: () => abandonedReason(runDir, waiting ? undefined : treeOf(status?.repo), status?.repo),
      action: 'fail-no-result',
      extraLines: [],
      identityOptions,
      now,
    });
    const { outcome, reason, intent } = settlement;
    if (outcome === 'closed') return { answer: closedStopResult(runDir, intent.proof, false) };
    if (waiting && outcome === 'deferred') return {};
    const repairAnswer = renderRepairResult(runDir, settlement);
    if (repairAnswer) return { answer: repairAnswer };
    if (waiting) return {};
    const repairDiscovered = repairKind !== undefined || initialRepairKind !== undefined;
    if (outcome === 'owner-alive' && !repairDiscovered) {
      return { request: requestMarkedStopUnderGate(runDir, gate, now) };
    }
    return { answer: unresolvedStop(runDir, repairDiscovered ? reason ?? outcome : reason) };
  } finally {
    await gate.release();
  }
}

export async function stopMarkedAttempt(runDir, {
  gateOptions, identityOptions, now = () => new Date(), waitMs, pollMs, onRequested = console.log,
  settleUnderGate = settleMarkedAttemptUnderGate, monotonicNow, waitForPoll,
} = {}) {
  let runId;
  try {
    runId = recordedRunId(runDir);
  } catch {
    return result(1, `Run ${runDir} has no readable run id; it was not changed.`);
  }
  const existing = inspectStop(runDir, runId, false);
  if (existing.answer) return existing.answer;
  if (existing.error) return unresolvedStop(runDir, existing.error);

  const closeOptions = { gateOptions, identityOptions, now, settleUnderGate };
  // Keep the request fence even if the discovery hint disappears before the gate is acquired.
  const { answer, request } = await stopUnderGate(runDir, runId, closeOptions, false, existing.repairKind);
  if (answer) return answer;

  // OW-149 D5 seals even an unused slot. A caller's live probe is only for the pre-wait check.
  sealProcessStartListing();
  const waitOptions = {
    ...closeOptions,
    identityOptions: { kill: identityOptions?.kill, probe: readTargetedProcessStarts([]) },
  };
  return waitForMarkedStop(runDir, request, {
    identityOptions: waitOptions.identityOptions, onRequested, waitMs, pollMs, monotonicNow, waitForPoll,
    inspect: () => inspectStop(runDir, runId, true),
    settle: async () => (await stopUnderGate(runDir, runId, waitOptions, true)).answer,
  });
}
