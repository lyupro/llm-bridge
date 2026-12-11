/** Judges the Plan_85 subscription-loopback proof using in-memory evidence and persistable summaries. */
import { judgeDirectDeliveries, witnessSummary } from '../../src/home/lib/runner/loopback-delivery-judge.mjs';
import { persistableObservation } from '../../src/home/lib/runner/loopback-observer.mjs';

export const PROBE_COMMAND = 'git show HEAD:fixture.txt';

function matchesProbeCall({ name, args }) {
  if (name !== 'exec_command') return false;
  const cmd = Array.isArray(args?.cmd) ? args.cmd.join(' ') : args?.cmd;
  return typeof cmd === 'string' && cmd.trim() === PROBE_COMMAND;
}

function matchesProbeWitness({ status, exitCode, command }) {
  return status === 'completed' && exitCode === 0 && typeof command === 'string' && command.includes(PROBE_COMMAND);
}

function summarizeRequest(observation, response, join) {
  const summary = persistableObservation(observation);
  // D45 keeps arbitrary request targets out of the record, including IDs in path segments.
  if (summary.path !== '/responses') summary.path = null;
  const isContinuation = observation === join.continuation;
  return {
    ...summary,
    response: response ? persistableObservation(response) : null,
    isContinuation,
    carriesJoinedCall: observation.auxiliary !== true && join.callId !== undefined &&
      (observation.calls ?? []).some(({ callId }) => callId === join.callId),
    ...(isContinuation ? { headerLines: join.headerLines, payloadMatch: join.payloadMatch } : {}),
  };
}

export function judgeProbe({ observations, witnesses, turnCompleted, codexExit, timedOut }) {
  const commands = witnesses.map(witnessSummary);
  const obligations = [{ key: PROBE_COMMAND, matchesCall: matchesProbeCall, matchesWitness: matchesProbeWitness, witnesses }];
  const { outcome, reason, requests, responses, deliveries } = judgeDirectDeliveries({
    observations, obligations, turnCompleted, codexExit, timedOut,
  });
  const [join = {}] = deliveries;
  return {
    outcome,
    reason,
    requests: requests.map((request) => summarizeRequest(request, responses?.get(request.seq), join)),
    witness: { count: commands.length, commands },
  };
}
