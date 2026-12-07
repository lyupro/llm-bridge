/** Evaluates one Plan_84 S4c3b4a OpenCode refusal turn. */
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { orderRuleMessage } from '../../src/home/lib/order-rules.mjs';
import { readWitness } from './host-tool-opencode-case.mjs';
import { parseOpenCodeStream } from './host-tool-opencode-stream.mjs';

const missingQuestions = orderRuleMessage('scout-questions', { violation: 'missing' }).trimEnd();

function hasExactKeys(value, first, second) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).length === 2 && Object.hasOwn(value, first) && Object.hasOwn(value, second);
}

function matchesErrorEnvelope(toolContent, resultText) {
  if (typeof toolContent !== 'string') return false;
  let envelope;
  try {
    envelope = JSON.parse(toolContent);
  } catch {
    return false;
  }
  return hasExactKeys(envelope, 'error', 'content') && hasExactKeys(envelope.error, 'type', 'message')
    && envelope.error.type === 'unknown' && typeof envelope.error.message === 'string'
    && envelope.error.message === resultText && Array.isArray(envelope.content) && envelope.content.length === 0;
}

export async function evaluateRefusal(tree, requests, {
  versionOk, status, timedOut, quiet, error,
}, { marker, hasForeignInstructions }) {
  const stream = await readWitness(path.join(tree.captureDir, 'stdout.jsonl'));
  const { pairs, problems, sessionId } = parseOpenCodeStream(stream);
  const [call] = pairs;
  const toolErrored = pairs.length === 1 && call.isError;
  // Plan_84 journal 2026-12-07 ~13:35 and advisor 2026-12-06_235223_plan84-s4c3b-rehearsal-20261206
  // require the validator's own diagnostic to distinguish a refusal from an unrelated host error.
  const refusalMatched = toolErrored && call.resultText.includes(missingQuestions);
  const events = problems.length === 0
    ? stream.split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line)) : [];
  const cleanStream = problems.length === 0 && sessionId !== null && !events.some((event) =>
    event?.type === 'error' || (typeof event?.sessionID === 'string' && event.sessionID !== sessionId));
  const lastText = events.findLast((event) => event?.type === 'text')?.part?.text;
  const finalText = typeof lastText === 'string' && lastText.trimEnd().endsWith(marker);
  const toolCalls = requests.filter(({ kind }) => kind === 'tool-call');
  const continuations = requests.filter(({ kind }) => kind === 'continuation');
  // Plan_84 journal 2026-12-07 ~13:52, live point 7: OpenCode 2.4.5 JSON-escapes the error in its tool message.
  const continuationSeen = toolErrored && call.resultText.length > 0 && continuations.length === 1
    && matchesErrorEnvelope(continuations[0].toolContent, call.resultText);

  const launchWitness = 'launches.jsonl';
  const [stubArgv, captures, runs] = await Promise.all([
    readWitness(tree.stubArgv), readdir(tree.captureDir), readdir(tree.runsRoot),
  ]);
  const bridgeWitnessPresent = captures.includes(launchWitness);
  const stubLaunches = stubArgv.split(/\r?\n/u).filter(Boolean).length;
  const bridgeLaunches = bridgeWitnessPresent
    ? (await readWitness(path.join(tree.captureDir, launchWitness))).split(/\r?\n/u).filter(Boolean).length : 0;
  const runsRootEntries = runs.length;
  const refused = versionOk && status === 0 && !timedOut && quiet && !error && cleanStream
    && refusalMatched && stubArgv === '' && !bridgeWitnessPresent && runsRootEntries === 0
    && toolCalls.length === 1 && continuationSeen && finalText && !hasForeignInstructions;
  return {
    sessionId, projectWorktree: tree.project, toolErrored, refusalMatched, stubLaunches, bridgeLaunches,
    runsRootEntries, continuationSeen, finalText, quiet, refused,
  };
}
