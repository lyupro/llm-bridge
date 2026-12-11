/** Judges the Plan_85 subscription-loopback proof using in-memory evidence and persistable summaries. */
import { createHash } from 'node:crypto';
import { persistableObservation } from '../../src/home/lib/runner/loopback-observer.mjs';
import { compareToolOutput } from '../../src/home/lib/runner/responses-request-decoder.mjs';

export const PROBE_COMMAND = 'git show HEAD:fixture.txt';
const commandStatuses = new Set(['in_progress', 'completed', 'failed', 'declined']);
const outputMarker = '\nOutput:\n';
const wrapperHeaders = /^(?:Chunk ID: [^\s\x00-\x1f\x7f]+\n)?Wall time: \d+(?:\.\d+)? seconds\nProcess exited with code 0(?:\nOriginal token count: \d+)?$/;
const fail = (reason, evidence) => ({ outcome: 'fail', reason, ...evidence });

function witnessSummary({ bytes, exitCode, status }) {
  return {
    bytes: bytes?.length ?? null,
    sha256: bytes ? createHash('sha256').update(bytes).digest('hex') : null,
    exitCode: Number.isInteger(exitCode) ? exitCode : null,
    status: commandStatuses.has(status) ? status : null,
  };
}

function matchesProbeCall({ name, args }) {
  if (name !== 'exec_command') return false;
  const cmd = Array.isArray(args?.cmd) ? args.cmd.join(' ') : args?.cmd;
  return typeof cmd === 'string' && cmd.trim() === PROBE_COMMAND;
}

function compareWrappedOutput({ shape, bytes }, witness) {
  const end = shape === 'string' ? bytes.indexOf(outputMarker) : -1;
  if (end < 0) return { knownWrapper: false, headerLines: 0, payloadMatch: false };
  const headers = bytes.toString('utf8', 0, end);
  const knownWrapper = wrapperHeaders.test(headers);
  let headerLines = 1;
  for (const byte of bytes.subarray(0, end)) {
    if (byte === 0x0a) headerLines += 1;
  }
  // D47 compares every byte after the host's delimiter, including trailing newlines.
  const payload = bytes.subarray(end + outputMarker.length);
  return {
    knownWrapper,
    headerLines,
    payloadMatch: knownWrapper && compareToolOutput({ shape, bytes: payload }, witness).match,
  };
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

function joinDirectResult(requests, responses, witnesses) {
  const callIds = new Set(requests.flatMap(({ calls }) => (calls ?? []).filter(matchesProbeCall).map(({ callId }) => callId)));
  const hasCustomOutput = requests.some(({ itemTypes }) => itemTypes?.custom_tool_call_output > 0);
  if (callIds.size === 0) {
    const hasCustomCall = requests.some(({ itemTypes }) => itemTypes?.custom_tool_call > 0);
    return fail(hasCustomCall || hasCustomOutput ? 'code-mode-route' : 'direct-call-missing');
  }
  if (callIds.size > 1) return { outcome: 'inconclusive', reason: 'ambiguous-calls' };

  const [callId] = callIds;
  const matchingWitnesses = witnesses.filter(({ status, exitCode, command }) =>
    status === 'completed' && exitCode === 0 && typeof command === 'string' && command.includes(PROBE_COMMAND));
  if (matchingWitnesses.length > 1) return { outcome: 'inconclusive', reason: 'ambiguous-witnesses', callId };
  const witness = matchingWitnesses[0];
  if (!witness?.bytes) return fail('witness-missing', { callId });

  // D47 attributes the result to the first continuation even if Codex replays it later.
  const continuation = requests.toSorted((a, b) => a.seq - b.seq)
    .find(({ items }) => items.some((item) => item.callId === callId));
  if (!continuation) {
    const customOutputOnly = hasCustomOutput && requests.every(({ items }) => items.length === 0);
    return fail(customOutputOnly ? 'code-mode-route' : 'result-missing', { callId });
  }
  const item = continuation.items.find((candidate) => candidate.callId === callId);
  const { knownWrapper, headerLines, payloadMatch } = compareWrappedOutput(item, witnessSummary(witness));
  const evidence = { callId, continuation, headerLines, payloadMatch };
  if (!knownWrapper) return fail('wrapper-unknown', evidence);
  if (!payloadMatch) return fail('payload-mismatch', evidence);
  const response = responses.get(continuation.seq);
  if (response?.completed !== true || !(response.upstreamStatus >= 200 && response.upstreamStatus < 300)) {
    return fail('continuation-incomplete', evidence);
  }
  return { outcome: 'pass', reason: 'direct-result-joined', ...evidence };
}

function decide({ requests, responses, witnesses, turnCompleted, codexExit, timedOut }) {
  if (timedOut) return fail('timeout');
  if (requests.some(({ decoded }) => decoded.reason === 'websocket-refused')) return fail('websocket-refused');
  if (requests.some(({ decoded }) => !decoded.ok)) return fail('decode-failed');
  if (requests.some(({ previousResponseId }) => previousResponseId)) return fail('previous-response-id');
  if (codexExit !== 0) return fail('codex-exit');
  if (!turnCompleted) return fail('turn-incomplete');
  return joinDirectResult(requests, responses, witnesses);
}

function indexResponses(observations, requests) {
  const requestSeqs = new Set(requests.map(({ seq }) => seq));
  const responses = new Map();
  for (const observation of observations) {
    if (observation.phase !== 'response') continue;
    // D48 requires an unambiguous response before its completion can support a join.
    if (!requestSeqs.has(observation.seq) || responses.has(observation.seq)) return null;
    responses.set(observation.seq, observation);
  }
  return responses;
}

export function judgeProbe({ observations, witnesses, turnCompleted, codexExit, timedOut }) {
  const commands = witnesses.map(witnessSummary);
  const requests = observations.filter(({ phase }) => phase !== 'response');
  const responses = indexResponses(observations, requests);
  const join = responses
    ? decide({ requests: requests.filter(({ auxiliary }) => auxiliary !== true), responses, witnesses, turnCompleted, codexExit, timedOut })
    : { outcome: 'inconclusive', reason: 'ambiguous-responses' };
  return {
    outcome: join.outcome,
    reason: join.reason,
    requests: requests.map((request) => summarizeRequest(request, responses?.get(request.seq), join)),
    witness: { count: commands.length, commands },
  };
}
