/** Verifies the OW-074 D2 diagnosis against synthetic frozen run artifacts. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonFileSync } from '../../src/home/lib/json-file.mjs';
import { capacitySilenceOf, finishedCapacitySilence } from '../../src/home/lib/meta/capacity-silence.mjs';
import { eventLines } from '../../src/home/lib/meta/events.mjs';
import { streamCaptureFacts } from '../../src/home/lib/meta/stream-capture.mjs';
import { resolveStatus } from '../../src/home/lib/meta/verdict.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { RECORDED_STATUS } from '../../src/home/lib/runner/recorded-statuses.mjs';
import { collect, exitCodeFor } from '../../src/home/lib/write-meta.mjs';
import { buildResult, makeRun } from './test-fixtures.mjs';

const fixtures = new URL('./fixtures/capacity-silence/', import.meta.url);
const incident = fs.readFileSync(new URL('incident.events.jsonl', fixtures), 'utf8');
const incidentStatus = readJsonFileSync(new URL('incident.status.json', fixtures));
const reconnect = eventLines(incident).at(-1).event;
const finalCapacity = {
  type: 'turn.failed',
  error: { message: 'Selected model is at capacity. Please try a different model.' },
};
const deadlineReason = 'run stopped on its deadline after 900018 ms';
const namedReason = `${deadlineReason}. Last transport report: model at capacity, then silence.`;
const stopFact = { kind: 'capacity-then-silence', version: 1 };
const agent = 'codex-build';

const append = (stream, ...events) => stream + events.map((event) => `${JSON.stringify(event)}\n`).join('');
const statusWithArrivals = (overrides = {}) => ({
  ...incidentStatus,
  stop: { ...incidentStatus.stop, arrivals: { ...incidentStatus.stop.receipts, ...overrides } },
});

function assertOrdinaryDeadline(meta) {
  assert.equal(meta.status, RECORDED_STATUS.FAIL);
  assert.equal(meta.reason, deadlineReason);
  assert.equal(Object.hasOwn(meta, 'stop_fact'), false);
}

test('the four-line incident records the stop fact while the deadline decides exit 1', async () => {
  const runDir = makeRun({ events: incident, status: incidentStatus });
  const { meta } = await collect(runDir, agent, EXIT.FAIL);
  const persisted = readJsonFileSync(path.join(runDir, 'meta.json'));
  const finished = readJsonFileSync(path.join(runDir, 'status.json'));

  assert.equal(meta.status, RECORDED_STATUS.FAIL);
  assert.equal(meta.exit, EXIT.FAIL);
  assert.equal(exitCodeFor(meta.status), EXIT.FAIL);
  assert.equal(meta.reason, namedReason);
  assert.deepEqual(meta.stop_fact, stopFact);
  assert.equal(persisted.reason, namedReason);
  assert.deepEqual(persisted.stop_fact, stopFact);
  assert.equal(finished.status, RECORDED_STATUS.FAIL);
  assert.equal(finished.stopped_on_deadline, true);
});

test('standalone verdict resolution reads the same frozen deadline evidence', () => {
  const runDir = makeRun({ events: incident, status: incidentStatus });
  const verdict = resolveStatus({ runDir, agent, exit: EXIT.FAIL, resultOk: false, result: null });

  assert.equal(verdict.reason, namedReason);
  assert.deepEqual(verdict.stopFact, stopFact);
});

test('finished diagnosis trusts a recorded fact even when the stream is unavailable', () => {
  const runDir = makeRun();
  const meta = { status: RECORDED_STATUS.FAIL, stop_fact: stopFact, reason: namedReason };
  assert.deepEqual(finishedCapacitySilence(runDir, meta), { fact: stopFact, reason: namedReason });
});

test('legacy diagnosis requires an absent field and a proven deadline verdict with no result', () => {
  const runDir = makeRun({ events: incident, status: incidentStatus });
  const meta = { status: RECORDED_STATUS.FAIL, result_ok: false, reason: deadlineReason };
  assert.deepEqual(finishedCapacitySilence(runDir, meta), { fact: stopFact, reason: namedReason });
  for (const overrides of [
    { stop_fact: { kind: stopFact.kind, version: 2 } },
    { stop_fact: null },
    { reason: 'run committed during a build' },
    { result_ok: true },
    { result_ok: undefined },
    { status: RECORDED_STATUS.OK },
    { status: RECORDED_STATUS.CAPACITY },
  ]) {
    assert.equal(finishedCapacitySilence(runDir, { ...meta, ...overrides }), null, JSON.stringify(overrides));
  }
  const damaged = makeRun({ events: incident.trimEnd(), status: incidentStatus });
  assert.equal(finishedCapacitySilence(damaged, meta), null);
});

const laterLines = [
  ['a partial JSON line', '{"type":\n'],
  ['a valid non-event value', '42\n'],
  ['an unrelated error', `${JSON.stringify({ type: 'error', message: 'transport interrupted' })}\n`],
  ['an unknown event', '{"type":"future.event"}\n'],
  ['a completed turn', '{"type":"turn.completed"}\n'],
];

for (const [label, line] of laterLines) {
  test(`${label} displaces the earlier capacity reconnect`, async () => {
    const runDir = makeRun({ events: incident + line, status: statusWithArrivals({ lines: 5 }) });

    assertOrdinaryDeadline((await collect(runDir, agent, EXIT.FAIL)).meta);
  });
}

test('a later matching reconnect replaces the displaced candidate', async () => {
  const second = { ...reconnect, message: reconnect.message.replace('2/5', '3/5') };
  const events = append(incident, { type: 'future.event' }, second);
  const runDir = makeRun({ events, status: statusWithArrivals({ lines: 6 }) });
  const { meta } = await collect(runDir, agent, EXIT.FAIL);

  assert.equal(meta.reason, namedReason);
  assert.deepEqual(meta.stop_fact, stopFact);
});

test('a trailing blank counts physically without replacing the nonblank candidate', async () => {
  const events = `${incident} \r\n`;
  const runDir = makeRun({ events, status: statusWithArrivals({ lines: 5 }) });
  const { meta } = await collect(runDir, agent, EXIT.FAIL);

  assert.deepEqual(meta.stop_fact, stopFact);
  const unmatchedCount = makeRun({ events, status: incidentStatus });
  assertOrdinaryDeadline((await collect(unmatchedCount, agent, EXIT.FAIL)).meta);
});

for (const attempt of ['2/5', '3/5']) {
  test(`a pass that recovers after reconnect ${attempt} remains successful`, async () => {
    const events = append(incident.replace('2/5', attempt), { type: 'turn.completed' });
    const status = { ...statusWithArrivals({ lines: 5 }), stopped_on_deadline: false };
    const runDir = makeRun({ events, status, result: buildResult([]) });
    const { meta } = await collect(runDir, agent, EXIT.OK);

    assert.equal(meta.status, RECORDED_STATUS.OK);
    assert.equal(exitCodeFor(meta.status), EXIT.OK);
    assert.equal(meta.reason, null);
    assert.equal(Object.hasOwn(meta, 'stop_fact'), false);
  });
}

const integrityCases = [
  ['false drain', { ...incidentStatus, stdio_drained: false }],
  ['missing drain', { ...incidentStatus, stdio_drained: undefined }],
  ['receipt count mismatch', statusWithArrivals({ lines: 3 })],
  ['missing receipt count', statusWithArrivals({ lines: undefined })],
  ['truncated arrivals', statusWithArrivals({ truncated: true })],
  ['incomplete arrival', statusWithArrivals({ incomplete: true })],
  ['arrival write error', statusWithArrivals({ write_error: 'disk full' })],
  ['missing arrival write status', statusWithArrivals({ write_error: undefined })],
  ['missing incomplete flag', statusWithArrivals({ incomplete: undefined })],
  ['unterminated final line', incidentStatus, incident.trimEnd()],
];

for (const [label, status, events = incident] of integrityCases) {
  test(`${label} leaves the ordinary deadline reason`, async () => {
    const runDir = makeRun({ events, status });

    assertOrdinaryDeadline((await collect(runDir, agent, EXIT.FAIL)).meta);
  });
}

const nonTransport = [
  ['an item error message', { type: 'item.completed', item: { type: 'error', message: reconnect.message } }],
  ['agent text', { type: 'item.completed', item: { type: 'agent_message', text: reconnect.message } }],
  ['an unfamiliar wrapper', { ...reconnect, message: reconnect.message.replace('Reconnecting...', 'Retrying...') }],
  ['a nested error payload', { type: 'error', error: { message: reconnect.message } }],
  // OW-074 D2: only a top-level `error` event is the transport report; a red probe that dropped the type check passed.
  ['another top-level event type', { type: 'warning', message: reconnect.message }],
];

for (const [label, event] of nonTransport) {
  test(`${label} does not prove a top-level capacity reconnect`, async () => {
    const beginning = incident.slice(0, incident.lastIndexOf('\n', incident.length - 2) + 1);
    const runDir = makeRun({ events: append(beginning, event), status: incidentStatus });

    assertOrdinaryDeadline((await collect(runDir, agent, EXIT.FAIL)).meta);
  });
}

test('a usable result leaves the ordinary reason when the deadline still wins', async () => {
  const runDir = makeRun({ events: incident, status: incidentStatus, result: buildResult([]) });
  const { meta } = await collect(runDir, agent, EXIT.OK);

  assert.equal(meta.result_ok, true);
  assert.equal(exitCodeFor(meta.status), EXIT.FAIL);
  assertOrdinaryDeadline(meta);
});

test('startup and build history still take precedence over a recorded deadline', async () => {
  const cases = [
    [{ events: '' }, /abandoned at startup/],
    [{ events: incident, headBefore: 'previous', headAfter: 'next' }, /commit/i],
    [{ events: incident, branchBefore: 'previous', branchAfter: 'next' }, /branch/i],
  ];
  for (const [artifacts, reason] of cases) {
    const runDir = makeRun({ ...artifacts, status: incidentStatus });
    const { meta } = await collect(runDir, agent, EXIT.FAIL);

    assert.equal(meta.status, RECORDED_STATUS.FAIL);
    assert.match(meta.reason, reason);
    assert.equal(Object.hasOwn(meta, 'stop_fact'), false);
  }
});

test('final capacity and quota retain their transport verdicts without a deadline', async () => {
  for (const [extra, expected, code] of [
    [[], RECORDED_STATUS.CAPACITY, EXIT.CAPACITY],
    [[{ type: 'error', message: 'quota exhausted' }], RECORDED_STATUS.LIMIT, EXIT.LIMIT],
  ]) {
    const events = append(incident, finalCapacity, ...extra);
    const status = { ...statusWithArrivals({ lines: 5 + extra.length }), stopped_on_deadline: false };
    const runDir = makeRun({ events, status });
    const { meta } = await collect(runDir, agent, EXIT.FAIL);

    assert.equal(meta.status, expected);
    assert.equal(exitCodeFor(meta.status), code);
    assert.equal(Object.hasOwn(meta, 'stop_fact'), false);
  }
});

test('a confirmed reconnect alone produces no fact without a winning deadline', async () => {
  const status = { ...incidentStatus, stopped_on_deadline: false };
  const runDir = makeRun({ events: incident, status });
  const { meta } = await collect(runDir, agent, EXIT.FAIL);

  assert.equal(meta.status, RECORDED_STATUS.FAIL);
  assert.match(meta.reason, /^Reconnecting/);
  assert.equal(Object.hasOwn(meta, 'stop_fact'), false);
});

test('the pure diagnosis returns frozen facts or an absence reason from frozen input', () => {
  const runDir = makeRun({ events: incident, status: incidentStatus });
  const evidence = Object.freeze({
    deadlineWon: true,
    resultOk: false,
    status: Object.freeze(incidentStatus),
    lastEventLine: Object.freeze(eventLines(incident).at(-1)),
    capture: Object.freeze(streamCaptureFacts({ runDir, status: incidentStatus })),
  });
  const present = capacitySilenceOf(evidence);
  const absent = capacitySilenceOf({ ...evidence, deadlineWon: false });

  assert.deepEqual(present, { present: true, fact: stopFact });
  assert.deepEqual(absent, { present: false, reason: 'deadline-did-not-win' });
  for (const answer of [present, present.fact, absent]) assert.ok(Object.isFrozen(answer));
});
