/** Publishes one pass's terminal records inside one held attempt gate. */
import fs from 'node:fs';
import path from 'node:path';
import { writeStatus } from '../meta/run-state.mjs';
import { END_CAUSE, RECOVERY_DISPOSITION } from '../meta/run-settlement.mjs';
import { composeVerdict } from '../meta/verdict-publication.mjs';
import { renderReply } from '../write-meta.mjs';
import { writeBuildAfter } from './build-evidence.mjs';
import { RECORDED_STATUS } from './recorded-statuses.mjs';
import { buildStopRecord } from './stop-record.mjs';
import { buildAcceptedStopIntent } from './worker-accepted-stop.mjs';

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
  const operatorStop = stop.trigger === 'operator-request';
  const marked = credential !== undefined;
  if (operatorStop) {
    if (!marked) return terminalRefusal('operator-stop-unmarked');
    // D24 records the direct child exit while descendant termination remains unverified.
    stop.tree_stop = { ...stop.tree_stop, state: 'unverified' };
  }
  const stopFields = {
    stopped_on_deadline: run.stoppedOnDeadline,
    elapsed_ms: run.elapsedMs,
    stdio_drained: run.stdioDrained,
    stop,
  };

  if (!marked) writeStatus(runDir, stopFields);
  if (!operatorStop && agent === 'codex-build') writeBuildAfter({ runDir, repoRoot: repo, isGitRepo });

  // OW-098 D22 keeps slow verdict preparation outside the publication window.
  const prepared = marked ? await deps.prepareVerdict(runDir, agent, run.exit, { stopFields }) : null;
  let acceptedVerdict = null;
  if (operatorStop) {
    const meta = composeVerdict(prepared);
    acceptedVerdict = { meta, reply: renderReply(prepared.runDir, prepared.agent, meta) };
  }
  const authority = marked ? await deps.acquireTerminalAuthority({ runDir, credential }) : null;
  if (marked && !authority.authorized) return terminalRefusal(authority.reason);
  const gateInput = authority ? { gate: authority.gate } : {};

  let verdict;
  let child = null;
  let refusal;
  try {
    if (operatorStop) {
      // D24 fences even an unreadable or dangling verdict entry before freezing a new close.
      if (fs.lstatSync(path.join(runDir, 'meta.json'), { throwIfNoEntry: false })) throw new Error('verdict-present');
      const intent = buildAcceptedStopIntent({
        credential, operatorStop: run.operatorStop, stopFields, verdict: acceptedVerdict, recoveryDecision: NO_RECOVERY,
      });
      await deps.publishSettlementIntent(runDir, authority.gate, intent);
      writeReport(runDir, agent);
      if (agent === 'codex-build') writeBuildAfter({ runDir, repoRoot: repo, isGitRepo });
      await deps.applySettlementIntent(runDir, authority.gate, intent);
      verdict = { meta: intent.verdict };
    } else {
      if (marked) writeStatus(runDir, stopFields);
      // OW-142 D2 gives the OK scout's report to gated verdict publication.
      if (agent === 'codex-build' || (marked && agent === 'codex-scout' && prepared.status !== RECORDED_STATUS.OK)) {
        writeReport(runDir, agent);
      }

      // Both collectors publish the verdict and final status before the reply can be seen.
      verdict = marked
        ? await deps.publishVerdict(prepared, gateInput)
        : await deps.collect(runDir, agent, run.exit, { writeUnattestedScoutReport: writeReport });
      let { meta, reply } = verdict;
      let recoveryDecision = NO_RECOVERY;
      if (allowRecovery && meta.continuation_eligibility?.automatic?.allowed === true) {
        const reservation = await deps.reserveRecoveryChild({ parentDir: runDir, meta, ...gateInput });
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
    }
  } catch (error) {
    if (!operatorStop) throw error;
    refusal = String(error?.message ?? error);
  } finally {
    if (authority) await authority.release();
  }
  if (refusal !== undefined) return terminalRefusal(refusal);
  // Plan_77 B6: the launcher must receive its reply before any autocommit delay.
  deps.commitRunRecord({ runDir });
  return { meta: verdict.meta, child };
}
