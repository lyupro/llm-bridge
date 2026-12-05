/** OW-098 D22 requires a pending handoff under the attempt gate so worker admission and external close arbitrate ownership before paid work. */
import { END_CAUSE, RECOVERY_DISPOSITION } from '../meta/run-settlement.mjs';
import { orderDiagnosticMessage } from '../order-diagnostics.mjs';
import { writeFailure } from '../write-meta.mjs';
import { issueAttemptHandoff } from './attempt-handoff.mjs';
import { closeOwnedConsoleAttempt, decideAttemptMarker } from './run-attempt-close.mjs';
import { recordedRunId } from './run-settlement-seal.mjs';

export async function prepareLauncherHandoff(runDir, { issue = issueAttemptHandoff } = {}) {
  try {
    const { marker, diagnostic } = decideAttemptMarker(runDir);
    if (marker === 'absent') return { marked: false };
    if (marker === 'integrity') return { refused: true, reason: diagnostic };

    const { issued, token, reason, credential } = await issue({ runDir, runId: recordedRunId(runDir) });
    if (issued === true) return { marked: true, token, credential };
    return { refused: true, reason };
  } catch (error) {
    return { refused: true, reason: `${error?.message ?? error}` };
  }
}

export function refuseLauncherHandoff(runDir, agent, reason) {
  const { meta, reply } = writeFailure(
    runDir,
    agent,
    `attempt handoff refused: ${reason}`,
    { action: 'runner-fault', extraLines: [orderDiagnosticMessage('codex-not-started')], preStart: true },
  );
  closeOwnedConsoleAttempt(runDir, { reply, observations: {
    finishedAt: meta.finished_at, endCause: END_CAUSE.pre_start_refusal,
    recoveryDecision: { disposition: RECOVERY_DISPOSITION.not_applicable, childRunId: null, reason: null },
  } });
}
