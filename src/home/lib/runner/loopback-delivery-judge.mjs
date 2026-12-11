/** Judges direct loopback deliveries from in-memory call, witness, and continuation evidence. */
import { createHash } from 'node:crypto';
import { compareToolOutput } from './responses-request-decoder.mjs';

const commandStatuses = new Set(['in_progress', 'completed', 'failed', 'declined']);
const outputMarker = '\nOutput:\n';
const wrapperHeaders = /^(?:Chunk ID: [^\s\x00-\x1f\x7f]+\n)?Wall time: \d+(?:\.\d+)? seconds\nProcess exited with code 0(?:\nOriginal token count: \d+)?$/;
const fail = (reason, evidence) => ({ outcome: 'fail', reason, ...evidence });

export function witnessSummary({ bytes, exitCode, status }) {
  return {
    bytes: bytes?.length ?? null,
    sha256: bytes ? createHash('sha256').update(bytes).digest('hex') : null,
    exitCode: Number.isInteger(exitCode) ? exitCode : null,
    status: commandStatuses.has(status) ? status : null,
  };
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

function joinDirectResult(requests, responses, { matchesCall, matchesWitness, witnesses }, claimedCallIds) {
  const callIds = new Set(requests.flatMap(({ calls }) => (calls ?? [])
    .filter(({ name, args }) => matchesCall({ name, args }))
    .map(({ callId }) => callId)));
  const hasCustomOutput = requests.some(({ itemTypes }) => itemTypes?.custom_tool_call_output > 0);
  if (callIds.size === 0) {
    const hasCustomCall = requests.some(({ itemTypes }) => itemTypes?.custom_tool_call > 0);
    return fail(hasCustomCall || hasCustomOutput ? 'code-mode-route' : 'direct-call-missing');
  }
  const [callId] = callIds;
  // D45 binds each obligation independently so one call cannot prove two deliveries.
  if (callIds.size > 1 || claimedCallIds.has(callId)) return { outcome: 'inconclusive', reason: 'ambiguous-calls' };
  claimedCallIds.add(callId);

  const matchingWitnesses = witnesses.filter((witness) => matchesWitness(witness));
  if (matchingWitnesses.length > 1) return { outcome: 'inconclusive', reason: 'ambiguous-witnesses', callId };
  const witness = matchingWitnesses[0];
  if (!witness?.bytes) return fail('witness-missing', { callId });

  // D47 attributes the result to the first continuation even if Codex replays it later.
  const continuation = requests.find(({ items }) => items.some((item) => item.callId === callId));
  if (!continuation) {
    const customOutputOnly = hasCustomOutput && requests.every(({ items }) => items.length === 0);
    return fail(customOutputOnly ? 'code-mode-route' : 'result-missing', { callId });
  }
  const item = continuation.items.find((candidate) => candidate.callId === callId);
  const { knownWrapper, headerLines, payloadMatch } = compareWrappedOutput(item, witnessSummary(witness));
  const evidence = { callId, continuation, headerLines, payloadMatch };
  if (!knownWrapper) return fail('wrapper-unknown', evidence);
  if (!payloadMatch) return fail('payload-mismatch', evidence);
  // D48/D49 require proof of completion for this continuation's own successful response.
  const response = responses.get(continuation.seq);
  if (response?.completed !== true || !(response.upstreamStatus >= 200 && response.upstreamStatus < 300)) {
    return fail('continuation-incomplete', evidence);
  }
  return { outcome: 'pass', reason: 'direct-result-joined', ...evidence };
}

function precheck({ requests, turnCompleted, codexExit, timedOut }) {
  // D45 shares the probe's refusal precedence so callers report the same cause.
  if (timedOut) return fail('timeout');
  if (requests.some(({ decoded }) => decoded.reason === 'websocket-refused')) return fail('websocket-refused');
  if (requests.some(({ decoded }) => !decoded.ok)) return fail('decode-failed');
  if (requests.some(({ previousResponseId }) => previousResponseId)) return fail('previous-response-id');
  if (codexExit !== 0) return fail('codex-exit');
  if (!turnCompleted) return fail('turn-incomplete');
  return null;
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

export function judgeDirectDeliveries({ observations, obligations, turnCompleted, codexExit, timedOut }) {
  const requests = observations.filter(({ phase }) => phase !== 'response');
  const responses = indexResponses(observations, requests);
  // D45 leaves redaction to the caller, which can match continuations by reference.
  const evidence = { requests, responses };
  if (!responses) return { outcome: 'inconclusive', reason: 'ambiguous-responses', ...evidence, deliveries: [] };

  const directRequests = requests.filter(({ auxiliary }) => auxiliary !== true);
  const refusal = precheck({ requests: directRequests, turnCompleted, codexExit, timedOut });
  if (refusal) return { ...refusal, ...evidence, deliveries: [] };

  const orderedRequests = directRequests.toSorted((a, b) => a.seq - b.seq);
  const claimedCallIds = new Set();
  const deliveries = obligations.map((obligation) => ({
    key: obligation.key,
    ...joinDirectResult(orderedRequests, responses, obligation, claimedCallIds),
  }));
  const firstFailure = deliveries.find(({ outcome }) => outcome !== 'pass');
  if (firstFailure) {
    const { outcome, reason, key } = firstFailure;
    return { outcome, reason, key, ...evidence, deliveries };
  }
  return { outcome: 'pass', reason: 'direct-result-joined', ...evidence, deliveries };
}
