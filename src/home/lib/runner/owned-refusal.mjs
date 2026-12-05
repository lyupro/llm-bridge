/** Writes an owned pre-start refusal of a run attempt only when the attempt is unmarked or its owner holds terminal authority. */
import { END_CAUSE, RECOVERY_DISPOSITION } from '../meta/run-settlement.mjs';
import { writeFailure } from '../write-meta.mjs';
import { acquireTerminalAuthority } from './attempt-authority.mjs';
import { withdrawAttemptHandoff } from './attempt-handoff.mjs';
import { closeOwnedConsoleAttempt, closeWorkerAttempt, decideAttemptMarker } from './run-attempt-close.mjs';

const REFUSAL_DEPS = {
  writeFailure, acquireTerminalAuthority, withdrawAttemptHandoff,
  closeOwnedConsoleAttempt, closeWorkerAttempt, decideAttemptMarker,
  writeStderr: (line) => process.stderr.write(line),
};

export async function writeOwnedRefusal({ runDir, agent, reason, failure, route, credential, withdrawHandoff = false, deps }) {
  deps = { ...REFUSAL_DEPS, ...deps };
  if (route !== 'console' && route !== 'file') throw new TypeError('An owned refusal requires a console or file route');
  const close = route === 'console' ? deps.closeOwnedConsoleAttempt : deps.closeWorkerAttempt;
  const publish = (gateInput) => {
    const { meta, reply } = deps.writeFailure(runDir, agent, reason, failure);
    close(runDir, { reply, observations: {
      finishedAt: meta.finished_at, endCause: END_CAUSE.pre_start_refusal,
      recoveryDecision: { disposition: RECOVERY_DISPOSITION.not_applicable, childRunId: null, reason: null },
    }, ...gateInput });
    return { written: true };
  };
  const leaveForCloser = (denial) => {
    const message = `${reason} (${denial}); attempt left to its closer`.replace(/[\r\n\u2028\u2029]+/g, ' ');
    deps.writeStderr(`run-codex: ${message}\n`);
    return { written: false, reason: denial };
  };

  const { marker } = deps.decideAttemptMarker(runDir);
  if (marker === 'absent') return publish({});
  if (marker !== 'marked') return leaveForCloser('marker-integrity');
  // D22 gives a registrar without a recorded owner no authority to publish.
  if (!credential) return leaveForCloser('missing-credential');
  const authority = await deps.acquireTerminalAuthority({ runDir, credential });
  if (!authority.authorized) return leaveForCloser(authority.reason);
  try {
    if (withdrawHandoff) {
      const withdrawal = deps.withdrawAttemptHandoff(authority);
      if (!withdrawal.withdrawn) return leaveForCloser(withdrawal.reason);
    }
    return publish({ gate: authority.gate });
  } finally {
    await authority.release();
  }
}
