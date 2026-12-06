/** OW-098 7.4g7c (D24) lets stop settle a departed owner under the named attempt's gate. */
import path from 'node:path';
import { readJson } from '../meta/paths.mjs';
import { recoverySuccessor } from '../meta/recovery-successor.mjs';
import { abandonedReason } from '../meta/run-state.mjs';
import { tryAttemptGate } from './attempt-gate.mjs';
import { settleMarkedAttemptUnderGate } from './external-close.mjs';
import { git, worktreeSnapshot } from './git-state.mjs';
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

export function existingStopResult(runDir, status) {
  const meta = readJson(path.join(runDir, 'meta.json'));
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

export async function stopMarkedAttempt(runDir, { gateOptions, identityOptions, now } = {}) {
  let runId;
  try {
    runId = recordedRunId(runDir);
  } catch {
    return result(1, `Run ${runDir} has no readable run id; it was not changed.`);
  }
  const status = readJson(path.join(runDir, 'status.json'));
  const existing = existingStopResult(runDir, status);
  if (existing) return existing;

  const gate = await tryAttemptGate({ ...gateOptions, runDir, runId, role: 'stop' });
  if (gate.busy) {
    return result(1, `Run ${runDir} is being closed or stopped by another process; nothing was changed. Try again shortly.`);
  }
  if (gate.unsupported) {
    return result(1, `Run ${runDir} cannot be stopped on this host (attempt gate unavailable); nothing was changed.`);
  }

  try {
    const { outcome, reason, replayed } = await settleMarkedAttemptUnderGate(runDir, gate, {
      agent: status.agent,
      reason: abandonedReason(runDir, treeOf(status.repo), status.repo),
      action: 'fail-no-result',
      extraLines: [],
      identityOptions,
      now,
    });
    if (outcome === 'closed') {
      const action = replayed ? 'completed the recorded close' : 'recorded';
      return result(0, `Stopped run ${runDir}: its owner had already exited; ${action} FAIL verdict.`);
    }
    if (outcome === 'owner-alive') {
      return result(1, `Run ${runDir} is a live marked attempt; stopping a live marked run is not available yet. It ends at its deadline, or use attach to wait for it.`);
    }
    if (outcome === 'repair') {
      return result(1, `Run ${runDir} has a partial close (${reason}); nothing was changed. Use unlock to repair it.`);
    }
    return result(1, `Run ${runDir} could not be stopped (${reason}); nothing was changed.`);
  } finally {
    await gate.release();
  }
}
