/** Judges the Plan_85 subscription-loopback proof using in-memory evidence and persistable summaries. */
import { createHash } from 'node:crypto';
import { persistableObservation } from '../../src/home/lib/runner/loopback-observer.mjs';
import { compareToolOutput } from '../../src/home/lib/runner/responses-request-decoder.mjs';

const commandStatuses = new Set(['in_progress', 'completed', 'failed', 'declined']);

function witnessSummary({ bytes, exitCode, status }) {
  return {
    bytes: bytes?.length ?? null,
    sha256: bytes ? createHash('sha256').update(bytes).digest('hex') : null,
    exitCode: Number.isInteger(exitCode) ? exitCode : null,
    status: commandStatuses.has(status) ? status : null,
  };
}

function uniqueOffset(haystack, needle) {
  if (!haystack || !needle) return -1;
  if (needle.length === 0) return haystack.length === 0 ? 0 : -1;
  const first = haystack.indexOf(needle);
  // Overlaps also make the occurrence ambiguous, so advance by one byte.
  return first >= 0 && haystack.indexOf(needle, first + 1) === -1 ? first : -1;
}

function compareWitness(item, witness, summary) {
  const offset = uniqueOffset(item.bytes, witness.bytes);
  return {
    exactMatch: summary.bytes !== null && compareToolOutput(item, summary).match,
    containsWitness: offset >= 0,
    prefixBytes: offset < 0 ? null : offset,
    suffixBytes: offset < 0 ? null : item.bytes.length - offset - witness.bytes.length,
  };
}

function summarizeRequest(observation, response, witnesses, summaries, fixtureBytes) {
  const summary = persistableObservation(observation);
  // D45 keeps arbitrary request targets out of the record, including IDs in path segments.
  if (summary.path !== '/responses') summary.path = null;
  return {
    ...summary,
    response: response ? persistableObservation(response) : null,
    items: summary.items.map((item, index) => {
      const observed = observation.items[index];
      return {
        ...item,
        containsFixture: uniqueOffset(observed.bytes, fixtureBytes) >= 0,
        witnessMatches: witnesses.map((witness, i) => compareWitness(observed, witness, summaries[i])),
      };
    }),
  };
}

function successfulResponse(response) {
  return response?.reason === null && response.upstreamStatus >= 200 && response.upstreamStatus < 300;
}

function decide({ requests, witness, turnCompleted, codexExit, timedOut }) {
  const fail = (reason) => ({ outcome: 'fail', reason });
  if (timedOut) return fail('timeout');
  if (requests.some(({ decoded }) => decoded.reason === 'websocket-refused')) return fail('websocket-refused');
  if (requests.some(({ decoded }) => !decoded.ok)) return fail('decode-failed');
  if (requests.some(({ previousResponseId }) => previousResponseId)) return fail('previous-response-id');
  if (requests.some(({ response }) => response && !successfulResponse(response))) return fail('upstream-status');
  if (codexExit !== 0) return fail('codex-exit');
  if (requests.length === 0) return fail('no-requests');
  if (!turnCompleted) return fail('turn-incomplete');
  if (witness.count > 1) return { outcome: 'inconclusive', reason: 'ambiguous-witnesses' };
  if (witness.commands[0]?.exitCode !== 0 || witness.commands[0].bytes === null) return fail('witness-missing');

  const candidates = requests.flatMap(({ items, response }) => items
    .filter(({ witnessMatches: [match] }) => match.exactMatch || match.containsWitness)
    .map(() => response));
  if (candidates.length > 1) return { outcome: 'inconclusive', reason: 'ambiguous-tool-outputs' };
  if (candidates.length === 0) return fail('witness-not-in-request');
  if (!successfulResponse(candidates[0])) return fail('upstream-status');
  return { outcome: 'pass', reason: 'witness-in-request' };
}

export function judgeProbe({ observations, witnesses, fixtureBytes, turnCompleted, codexExit, timedOut }) {
  const responses = new Map(observations.filter(({ phase }) => phase === 'response')
    .map((response) => [response.seq, response]));
  const commands = witnesses.map(witnessSummary);
  const witness = { count: commands.length, commands };
  const requests = observations.filter(({ phase }) => phase !== 'response')
    .map((request) => summarizeRequest(request, responses.get(request.seq), witnesses, commands, fixtureBytes));
  return { ...decide({ requests, witness, turnCompleted, codexExit, timedOut }), requests, witness };
}
