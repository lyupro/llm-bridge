#!/usr/bin/env node
/**
 * Turns one Codex run directory into accounting plus a verdict:
 *   node write-meta.mjs <runDir> <agent> <exitCode>
 *
 * This is the public entry point for collecting a run's artifacts. It writes meta.json — accounting
 * for the two transport files — and derives the run status from what is actually on disk:
 * exit code, structured events, result file, git state.
 * A dispatcher agent therefore cannot report an outcome its own run does not support.
 *
 * The reply lines printed here ARE the reply. Agents forward this stdout verbatim
 * instead of composing prose, which is what keeps a delegated run at five lines.
 *
 * All agents go through this file: accounting and verdict must not fork into
 * three slightly different copies.
 *
 * The work itself lives in meta/, one concern per module: paths.mjs reads artifacts and
 * makes two spellings of a path meet, chain.mjs finds the earlier passes of the same task,
 * run-state.mjs keeps status.json honest, verdict.mjs decides OK/FAIL/LIMIT, reply.mjs
 * renders the lines. Importers name this file and nothing below it.
 */
import { EXIT } from './runner/exit-codes.mjs';
import { RECORDED_STATUS, isRecordedStatus, recordedStatus } from './runner/recorded-statuses.mjs';
import { orderDiagnosticMessage } from './order-diagnostics.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeStatus } from './meta/run-state.mjs';
import {
  composeVerdict, prepareVerdict as prepareRecordedVerdict, publishVerdict as publishRecordedVerdict,
  renderReply as renderRecordedReply,
} from './meta/verdict-publication.mjs';
import { writeRunJsonAtomic } from './atomic-json.mjs';
import { requireHeldAttemptGate } from './runner/attempt-gate.mjs';
import { readJson } from './meta/paths.mjs';
import { measureWriteRefusal } from './meta/write-refusal-measurement.mjs';
import { assessStop } from './meta/stop-assessment.mjs';
import { capacitySilenceDeadlineVerdict, finishedCapacitySilence } from './meta/capacity-silence.mjs';
import { consecutiveEmptyResumes } from './meta/empty-resumes.mjs';
import { deadlineReason } from './meta/deadline.mjs';
import { AGENTS } from './meta/reply.mjs';

export { expandDeclared, globToRegExp, readJson } from './meta/paths.mjs';
export { chainBaseline, chainRuns, taskFingerprint } from './meta/chain.mjs';
export { abortedPreStart, startedRuns } from './meta/pre-start.mjs';
export {
  abandonedBranchDrift,
  activeRun,
  activeRunDetails,
  markAbandoned,
  noRecountLine,
  writeFailure,
} from './meta/run-state.mjs';
export { outOfScope, reportVersusWork } from './meta/verdict.mjs';
export { RUNNER_VERSION } from './meta/verdict-publication.mjs';
export { AGENTS, writeStatus };

/**
 * Folder name a repository gets inside codex-runs. A repo whose own folder starts with a
 * dot (~/.claude, ~/.omc) would otherwise produce a hidden run folder that plain `ls` does
 * not show and that reads as a service directory rather than a project.
 */
export const projectFolder = (repoRoot) => path.basename(repoRoot).replace(/^\.+/, '') || 'repo';

/**
 * Reads the run directory, writes meta.json, resolves to {meta, reply}. `reply` is the
 * exact text a dispatcher is allowed to return. Async because a refused build awaits the
 * folder-rights measurement before meta.json is published (OW-092 D4).
 */
export async function collect(runDir, agent, exitCode, {
  measureWriteRefusal: measureFn = measureWriteRefusal, writeUnattestedScoutReport,
} = {}) {
  const prepared = await prepareVerdict(runDir, agent, exitCode, { measureWriteRefusal: measureFn });
  if (agent === 'codex-scout' && prepared.status !== RECORDED_STATUS.OK) writeUnattestedScoutReport?.(runDir, agent);
  return publishVerdict(prepared);
}

export async function prepareVerdict(runDir, agent, exitCode, options) {
  const prepared = await prepareRecordedVerdict(runDir, agent, exitCode, options);
  if (prepared.status !== RECORDED_STATUS.FAIL || prepared.trailingMeta.result_ok !== false) return prepared;
  const launched = { ...readJson(path.join(runDir, 'status.json')), ...options.stopFields };
  const deadlineStopReason = deadlineReason(runDir, launched);
  if (!deadlineStopReason || !prepared.reason?.startsWith(`${deadlineStopReason}. `)) return prepared;
  const { stopFact, reason } = capacitySilenceDeadlineVerdict({ runDir, resultOk: false, launched, deadlineStopReason });
  return stopFact && reason === prepared.reason ? Object.freeze({ ...prepared, stopFact }) : prepared;
}

export function publishVerdict(prepared, { gate } = {}) {
  if (prepared.stopFact === undefined) return publishRecordedVerdict(prepared, { gate });

  const { runDir, agent, stopFact } = prepared;
  // OW-098 D22 applies the same publication gate to the OW-074 capacity verdict.
  if (gate !== undefined) requireHeldAttemptGate(runDir, gate);
  const meta = { ...composeVerdict(prepared), stop_fact: stopFact };
  Object.assign(meta, assessStop({
    status: meta.status, resultOk: meta.result_ok, agentWrites: prepared.agentWrites, threadId: meta.session_id,
    turnFailed: prepared.turnFailed, outputLimit: prepared.outputLimit,
    stop: meta.stop, stopFact, silencePolicy: meta.silence_policy,
    recoveryPolicy: meta.recovery_policy, resumedFrom: meta.resumed_from,
    emptyResumes: consecutiveEmptyResumes({ runsRoot: path.dirname(runDir), run: path.basename(runDir) }),
  }));
  writeRunJsonAtomic(path.join(runDir, 'meta.json'), meta);
  writeStatus(runDir, { state: 'finished', status: meta.status, finished_at: meta.finished_at });
  return { meta, reply: renderReply(runDir, agent, meta) };
}

export function renderReply(runDir, agent, meta) {
  return renderCapacitySilenceReply(runDir, agent, meta) ?? renderRecordedReply(runDir, agent, meta);
}

export function renderCapacitySilenceReply(runDir, agent, meta) {
  const diagnosis = finishedCapacitySilence(runDir, meta);
  if (!diagnosis) return null;
  const { fact, reason } = diagnosis;
  const assessment = meta.situation?.kind === fact.kind ? null : assessStop({
    status: meta.status, resultOk: false, agentWrites: AGENTS[agent]?.writes, threadId: meta.session_id,
    stop: meta.stop, stopFact: fact, silencePolicy: meta.silence_policy,
    recoveryPolicy: meta.recovery_policy, resumedFrom: meta.resumed_from,
  });
  return renderRecordedReply(runDir, agent, { ...meta, ...assessment, reason, result_ok: false });
}

/**
 * Exit code numbers live in runner/exit-codes.mjs.
 * USAGE is the launcher's argument error and never comes from here.
 */
export function exitCodeFor(status) {
  // attach.mjs can have no recorded meta; absence is not an unknown status.
  if (status === null || status === undefined) return EXIT.FAIL;
  if (!isRecordedStatus(status)) {
    throw new Error(orderDiagnosticMessage('run-status-known', { status }));
  }
  return recordedStatus(status).exitCode;
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const [runDir, agent, exitCode] = process.argv.slice(2);
  if (!runDir || !agent) {
    console.error('usage: node write-meta.mjs <runDir> <agent> <exitCode>');
    process.exit(EXIT.FAIL);
  }
  // Let this module finish evaluating before loading the runner's settlement graph.
  import('./runner/run-attempt-close.mjs').then(async ({ decideAttemptMarker }) => {
    const { marker, diagnostic } = decideAttemptMarker(runDir);
    if (marker !== 'absent') {
      // OW-098 D22 gives terminal publication authority to the attempt owner.
      const reason = diagnostic === null ? marker : `${marker} (${diagnostic})`;
      console.error(`write-meta: cannot collect without terminal authority: ${reason.replace(/[\r\n\u2028\u2029]+/g, ' ')}`);
      process.exit(EXIT.FAIL);
    }
    const { meta, reply } = await collect(runDir, agent, exitCode);
    console.log(reply);
    process.exit(exitCodeFor(meta.status));
  });
}
