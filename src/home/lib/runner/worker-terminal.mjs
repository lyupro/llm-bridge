/** Publishes one pass's terminal records inside one held attempt gate. */
import { writeStatus } from '../meta/run-state.mjs';
import { END_CAUSE, RECOVERY_DISPOSITION } from '../meta/run-settlement.mjs';
import { renderReply } from '../write-meta.mjs';
import { writeBuildAfter } from './build-evidence.mjs';
import { buildStopRecord } from './stop-record.mjs';

export const NO_RECOVERY = Object.freeze({
  disposition: RECOVERY_DISPOSITION.not_applicable, childRunId: null, reason: null,
});

function endCauseForStop(trigger) {
  switch (trigger) {
    case 'exit': return END_CAUSE.completed;
    case 'deadline': return END_CAUSE.deadline_stop;
    case 'stream-error':
    case 'spawn-error': return END_CAUSE.infrastructure_failure;
    default: return null;
  }
}

function terminalRefusal(reason) {
  process.stderr.write(`run-codex: worker terminal authority denied: ${reason}\n`);
  return null;
}

export async function finishWorkerPass({ runDir, cfg, run, credential, allowRecovery, writeReport }, deps) {
  const { agent, repo, is_git_repo: isGitRepo } = cfg;
  // This runner-owned fact cannot be forged through events.jsonl, which Codex can write.
  // Written even when no deadline fired: `false` is the marker that a runner was watching,
  // and an archived run with no field at all must stay distinguishable from a run that lived.
  // `stdio_drained: false` separately records an exit that needed the grace fallback because
  // a grandchild kept a pipe open, the distinction the 2026-08-06 incident made necessary.
  const stop = buildStopRecord(run, runDir, agent);
  const stopFields = {
    stopped_on_deadline: run.stoppedOnDeadline,
    elapsed_ms: run.elapsedMs,
    stdio_drained: run.stdioDrained,
    stop,
  };

  const marked = credential !== undefined;
  if (!marked) writeStatus(runDir, stopFields);
  if (agent === 'codex-build') writeBuildAfter({ runDir, repoRoot: repo, isGitRepo });

  // OW-098 D22 keeps slow verdict preparation outside the publication window.
  const prepared = marked ? await deps.prepareVerdict(runDir, agent, run.exit, { stopFields }) : null;
  const authority = marked ? await deps.acquireTerminalAuthority({ runDir, credential }) : null;
  if (marked && !authority.authorized) return terminalRefusal(authority.reason);
  const gateInput = authority ? { gate: authority.gate } : {};

  let verdict;
  let child = null;
  try {
    if (marked) writeStatus(runDir, stopFields);
    writeReport(runDir, agent);

    // Both collectors publish the verdict and final status before the reply can be seen.
    verdict = marked
      ? await deps.publishVerdict(prepared, gateInput)
      : await deps.collect(runDir, agent, run.exit);
    let { meta, reply } = verdict;
    let recoveryDecision = NO_RECOVERY;
    if (allowRecovery && meta.continuation_eligibility?.automatic?.allowed === true) {
      const reservation = deps.reserveRecoveryChild({ parentDir: runDir, meta, ...gateInput });
      if (reservation.reserved) {
        // A12/A15: reservation publishes the parent's pointer before its reply can be seen.
        child = reservation;
        recoveryDecision = { disposition: RECOVERY_DISPOSITION.reserved, childRunId: child.childRunId, reason: null };
        reply = renderReply(runDir, agent, meta);
      } else {
        if (marked && reservation.reason === 'authority-refused') return terminalRefusal(reservation.reason);
        writeStatus(runDir, {
          recovery_refused: { reason: reservation.reason, at: new Date().toISOString() },
        });
        recoveryDecision = { disposition: RECOVERY_DISPOSITION.refused, childRunId: null, reason: reservation.reason };
      }
    }
    deps.closeWorkerAttempt(runDir, { reply, observations: {
      finishedAt: meta.finished_at, endCause: endCauseForStop(stop.trigger), recoveryDecision,
    }, ...gateInput });
  } finally {
    if (authority) await authority.release();
  }
  // Plan_77 B6: the launcher must receive its reply before any autocommit delay.
  deps.commitRunRecord({ runDir });
  return { meta: verdict.meta, child };
}
