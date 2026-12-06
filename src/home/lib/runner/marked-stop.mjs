/** OW-098 D24 resolves a marked stop from the named attempt's verdict, saved intent, or gated owner state. */
import path from 'node:path';
import { readJson } from '../meta/paths.mjs';
import { recoverySuccessor } from '../meta/recovery-successor.mjs';
import { INTENT_PROOF_KIND, readSettlementIntent } from '../meta/run-settlement-intent.mjs';
import { abandonedReason } from '../meta/run-state.mjs';
import { hasPendingIntent } from './abandoned-sweep.mjs';
import { tryAttemptGate } from './attempt-gate.mjs';
import { settleMarkedAttemptUnderGate } from './external-close.mjs';
import { git, worktreeSnapshot } from './git-state.mjs';
import { requestMarkedStopUnderGate, waitForMarkedStop } from './marked-stop-request.mjs';
import { recordedRunId } from './run-settlement-seal.mjs';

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

function closedStopResult(runDir, intent, replayed) {
  if (intent.proof.kind === INTENT_PROOF_KIND.owner_stop_observed) {
    return result(0, 'Worker observed child exit; descendant termination unverified. Recorded FAIL verdict.');
  }
  const action = replayed ? 'completed the recorded close' : 'recorded';
  return result(0, `Stopped run ${runDir}: its owner had already exited; ${action} FAIL verdict.`);
}

function inspectStop(runDir, runId, waiting) {
  try {
    if (recordedRunId(runDir) !== runId) return { error: 'gate-mismatch' };
  } catch {
    return { error: 'gate-mismatch' };
  }
  const status = readJson(path.join(runDir, 'status.json'));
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
    return { answer: closedStopResult(runDir, saved.value, true) };
  }
  return { status, answer: !waiting || hasVerdict ? existingStopResult(runDir, status, meta) : undefined };
}

function unresolvedStop(runDir, reason) {
  return result(1, `Run ${runDir} could not be stopped (${reason}); nothing was changed.`);
}

async function stopUnderGate(runDir, runId, { gateOptions, identityOptions, now }, waiting) {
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
    const { status, answer, error } = inspectStop(runDir, runId, waiting);
    if (answer) return { answer };
    if (error) return waiting ? {} : { answer: unresolvedStop(runDir, error) };

    const { outcome, reason, replayed, intent } = await settleMarkedAttemptUnderGate(runDir, gate, {
      agent: status?.agent,
      reason: abandonedReason(runDir, treeOf(status?.repo), status?.repo),
      action: 'fail-no-result',
      extraLines: [],
      identityOptions,
      now,
    });
    if (outcome === 'closed') return { answer: closedStopResult(runDir, intent, replayed) };
    if (waiting) return {};
    if (outcome === 'owner-alive') {
      return { request: requestMarkedStopUnderGate(runDir, gate, now) };
    }
    if (outcome === 'repair') {
      return { answer: result(1, `Run ${runDir} has a partial close (${reason}); nothing was changed. Use unlock to repair it.`) };
    }
    return { answer: unresolvedStop(runDir, reason) };
  } finally {
    await gate.release();
  }
}

export async function stopMarkedAttempt(runDir, {
  gateOptions, identityOptions, now = () => new Date(), waitMs, pollMs, onRequested = console.log,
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

  const closeOptions = { gateOptions, identityOptions, now };
  const { answer, request } = await stopUnderGate(runDir, runId, closeOptions, false);
  if (answer) return answer;

  return waitForMarkedStop(runDir, request, {
    identityOptions, onRequested, waitMs, pollMs,
    inspect: () => inspectStop(runDir, runId, true),
    settle: async () => (await stopUnderGate(runDir, runId, closeOptions, true)).answer,
  });
}
