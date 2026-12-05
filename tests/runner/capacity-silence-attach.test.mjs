/** Verifies that OW-074 D2 blocks ready grants on first delivery and every attach path. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonFileSync } from '../../src/home/lib/json-file.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { orderRuleMessage } from '../../src/home/lib/order-rules.mjs';
import { lastRunHints, readyGrantLines } from '../../src/home/lib/runner/continuation-outcome.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { RECORDED_STATUS } from '../../src/home/lib/runner/recorded-statuses.mjs';
import { collect, renderReply } from '../../src/home/lib/write-meta.mjs';
import { COMPLETED_COMMAND } from '../meta/test-fixtures.mjs';
import { attaching, fixture, order, run, running } from './attach-fixtures.mjs';

const fixtures = new URL('../meta/fixtures/capacity-silence/', import.meta.url);
const events = fs.readFileSync(new URL('incident.events.jsonl', fixtures), 'utf8');
const frozen = readJsonFileSync(new URL('incident.status.json', fixtures));
const runName = '2026-12-02_161857_capacity-silence';
const agent = 'codex-scout';
const variant = 'capacity-then-silence';
const deadlineReason = 'run stopped on its deadline after 900018 ms';
const namedReason = `${deadlineReason}. Last transport report: model at capacity, then silence.`;
const action = orderDiagnosticMessage('next-action', { variant });
const noGrant = orderRuleMessage('ready-grant-line', { variant });
const recoveryPolicy = { enabled: true, brake: { value: 'on' }, budget_ms: 120000 };
const silencePolicy = { threshold_ms: 60000 };
const stop = {
  ...frozen.stop,
  stopped_at: '2026-12-02T15:33:58.090Z',
  tree_stop: { state: 'stopped' },
  session: {
    state: 'observed',
    at_reference: { last_record_at: '2026-12-02T15:30:24.156Z', commands: { state: 'none' } },
  },
};

function setup(t, { stream = events, status = {}, files = {} } = {}) {
  const runsRoot = fixture(t);
  const repo = path.join(runsRoot, 'repo');
  const dir = run(runsRoot, runName, running(repo, { ...frozen, stop, agent, ...status }), {
    'events.jsonl': stream,
    'stderr.log': '',
    'worker.json': JSON.stringify({ recovery_policy: recoveryPolicy, silence_policy: silencePolicy }),
    ...files,
  });
  return { runsRoot, dir, args: order(runsRoot, repo, { chain: [runName] }) };
}

function assertIncidentReply(reply) {
  const rows = reply.split('\n');
  assert.equal(rows.find((row) => row.startsWith(`${RECORDED_STATUS.FAIL} —`)), `${RECORDED_STATUS.FAIL} — ${namedReason}`);
  assert.deepEqual(rows.filter((row) => row.startsWith('Action:')), [action]);
  assert.equal(rows.at(-1), action);
  assert.match(reply, /^Situation: capacity-then-silence\b/mu);
  assert.match(reply, /^Continuation: automatic blocked \([^\n]*capacity-then-silence[^\n]* · grant blocked \(capacity-then-silence\)$/mu);
  assert.deepEqual(rows.filter((row) => row.startsWith('Ready grant line:')), [noGrant]);
  assert.doesNotMatch(reply, /(?:\bReady (?:resume|retry) line:|\b(?:resume|retry|continue):)/u);
}

function assertHints(runsRoot) {
  assert.equal(readyGrantLines(runsRoot, [runName], agent, 'retry anyway'), noGrant);
  assert.equal(lastRunHints(runsRoot, [runName], agent, 'retry anyway'),
    `Last run: ${runName}. Outcome: ${RECORDED_STATUS.FAIL} — ${namedReason} ${noGrant}`);
}

function writeReply(dir, reply) {
  fs.writeFileSync(path.join(dir, 'reply.txt'), `${reply}\n`, 'utf8');
}

function workerDies(t) {
  const kill = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid === process.pid && signal === 0) throw Object.assign(new Error('Process gone'), { code: 'ESRCH' });
    return kill.call(process, pid, signal);
  });
}

for (const delivery of ['cached', 'waiting', 'metadata only']) {
  test(`new verdict guards first delivery and ${delivery} attach under permissive recovery`, async (t) => {
    const { runsRoot, dir, args } = setup(t);
    const { meta, reply } = await collect(dir, agent, EXIT.FAIL);
    const recorded = readJsonFileSync(path.join(dir, 'meta.json'));
    assert.deepEqual(recorded.stop_fact, { kind: variant, version: 1 });
    assert.equal(recorded.situation.kind, variant);
    assert.deepEqual(recorded.continuation_eligibility, meta.continuation_eligibility);
    assert.equal(recorded.continuation_eligibility.automatic.allowed, false);
    assert.ok(recorded.continuation_eligibility.automatic.blocking_reasons.includes(variant));
    assert.equal(recorded.continuation_eligibility.grant.allowed, false);
    assert.deepEqual(recorded.continuation_eligibility.grant.blocking_reasons, [variant]);
    assertIncidentReply(reply);
    assertHints(runsRoot);

    if (delivery === 'cached') writeReply(dir, reply);
    const attached = await attaching({ ...args, beforeWait: () => {
      if (delivery === 'waiting') writeReply(dir, reply);
      else if (delivery === 'metadata only') workerDies(t);
      else assert.fail('cached attach should never wait');
    } });
    assert.equal(attached.code, EXIT.FAIL);
    assert.equal(attached.lines.at(-1), reply);
    assertIncidentReply(attached.lines.join('\n'));
  });
}

// The saved incident advertised a ready resume between the continuation and treatment rows.
const legacyReply = [
  `${RECORDED_STATUS.FAIL} — ${deadlineReason}`,
  orderDiagnosticMessage('next-action', { variant: 'fail-no-result' }),
  'Situation: evidence-unknown · silence=213934 ms · threshold=unconfigured · command=unknown',
  'Continuation: automatic blocked (threshold-unconfigured) · grant allowed',
  `Ready resume line: resume: ${runName} — continue after evidence-unknown (continues that pass's Codex thread under order order-1).`,
  'Treatment: inspect-evidence · diagnostic only, nothing runs it',
].join('\n');
const legacyMeta = {
  agent, status: RECORDED_STATUS.FAIL, result_ok: false, reason: deadlineReason,
  exit: EXIT.FAIL, events_bytes: Buffer.byteLength(events), stderr_bytes: 0,
  stop, session_id: 'incident-thread', recovery_policy: recoveryPolicy, silence_policy: silencePolicy,
};
const serializedMeta = `${JSON.stringify(legacyMeta)}\n`;

for (const delivery of ['cached', 'waiting', 'already stopped']) {
  test(`legacy ${delivery} attach re-renders the frozen verdict without changing its files`, async (t) => {
    const files = { 'meta.json': serializedMeta };
    if (delivery === 'cached') files['reply.txt'] = `${legacyReply}\n`;
    const status = delivery === 'already stopped' ? { pid: null, state: 'finished' } : {};
    const { runsRoot, dir, args } = setup(t, { files, status });
    const statusPath = path.join(dir, 'status.json');
    const statusBefore = fs.readFileSync(statusPath, 'utf8');
    assertIncidentReply(renderReply(dir, agent, legacyMeta));
    assertHints(runsRoot);

    const attached = await attaching({ ...args, beforeWait: () => {
      assert.equal(delivery, 'waiting');
      writeReply(dir, legacyReply);
    } });
    assert.equal(attached.code, EXIT.FAIL);
    assertIncidentReply(attached.lines.join('\n'));
    assert.equal(fs.readFileSync(statusPath, 'utf8'), statusBefore);
    assert.equal(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'), serializedMeta);
    const replyFile = path.join(dir, 'reply.txt');
    if (delivery === 'already stopped') assert.equal(fs.existsSync(replyFile), false);
    else assert.equal(fs.readFileSync(replyFile, 'utf8'), `${legacyReply}\n`);
  });
}

test('a C1 cached reply is replaced using its recorded fact even without the original stream', async (t) => {
  const c1Meta = { ...legacyMeta, reason: namedReason, stop_fact: { kind: variant, version: 1 } };
  const { runsRoot, args } = setup(t, {
    stream: '',
    files: { 'meta.json': JSON.stringify(c1Meta), 'reply.txt': legacyReply.replace(deadlineReason, namedReason) },
  });
  const attached = await attaching(args);
  assert.equal(attached.code, EXIT.FAIL);
  assertIncidentReply(attached.lines.join('\n'));
  assertHints(runsRoot);
});

test('ordinary deadline keeps its existing Action and ready grants under the same recovery policy', async (t) => {
  const stream = events.replace(/[^\n]+\n$/u, '{"type":"error","message":"ordinary reconnect"}\n');
  const { runsRoot, dir, args } = setup(t, { stream });
  const { meta, reply } = await collect(dir, agent, EXIT.FAIL);
  assert.equal(Object.hasOwn(meta, 'stop_fact'), false);
  assert.equal(meta.status, RECORDED_STATUS.FAIL);
  assert.equal(meta.reason, deadlineReason);
  assert.equal(meta.situation.kind, 'silent-stall-candidate');
  assert.equal(meta.continuation_eligibility.automatic.allowed, true);
  assert.equal(meta.continuation_eligibility.grant.allowed, true);
  assert.ok(reply.includes(orderDiagnosticMessage('next-action', { variant: 'fail-no-result' })));
  assert.match(reply, /^Ready resume line: resume:/mu);
  writeReply(dir, reply);
  const attached = await attaching(args);
  assert.equal(attached.code, EXIT.FAIL);
  assert.equal(attached.lines.at(-2), reply);
  assert.equal(attached.lines.at(-1), readyGrantLines(runsRoot, [runName], agent));
  assert.match(attached.lines.at(-1), /Ready grant line: continue:.*Ready retry line: retry:/u);
});

test('unrelated legacy FAIL keeps its saved reply and appended grants despite the incident stream', async (t) => {
  const meta = { ...legacyMeta, reason: 'an unrelated failure won the verdict' };
  const reply = legacyReply.replace(deadlineReason, meta.reason);
  const { runsRoot, args } = setup(t, { files: { 'meta.json': JSON.stringify(meta), 'reply.txt': reply } });
  const attached = await attaching(args);
  assert.equal(attached.code, EXIT.FAIL);
  assert.equal(attached.lines.at(-2), reply);
  assert.equal(attached.lines.at(-1), readyGrantLines(runsRoot, [runName], agent));
  assert.match(attached.lines.at(-1), /Ready grant line: continue:.*Ready retry line: retry:/u);
});

for (const [label, expected, tail, files] of [
  ['recovered run', RECORDED_STATUS.OK, [COMPLETED_COMMAND, { type: 'turn.completed' }],
    { 'result.json': JSON.stringify({ answer:
      'The reconnect was followed by a completed command and a completed turn. The result was usable, so the ' +
      'initial transport warning did not determine the verdict. The recorded command output and final turn ' +
      'event give independent evidence that the worker resumed progress and completed the order.' }) }],
  ['explicit capacity', RECORDED_STATUS.CAPACITY,
    [{ type: 'turn.failed', error: { message: 'Selected model is at capacity. Please try a different model.' } }], {}],
]) {
  test(`${label} keeps its own first-delivery and cached reply`, async (t) => {
    const { dir, args } = setup(t, {
      stream: events + tail.map((event) => `${JSON.stringify(event)}\n`).join(''),
      status: { stopped_on_deadline: false, stop: { ...stop, receipts: { ...stop.receipts, lines: 4 + tail.length } } },
      files,
    });
    const { meta, reply } = await collect(dir, agent, expected === RECORDED_STATUS.OK ? EXIT.OK : EXIT.CAPACITY);
    assert.equal(meta.status, expected, meta.reason);
    assert.equal(Object.hasOwn(meta, 'stop_fact'), false);
    assert.doesNotMatch(reply, /capacity-then-silence/u);
    writeReply(dir, reply);
    const attached = await attaching(args);
    if (expected === RECORDED_STATUS.OK) {
      assert.equal(attached.code, EXIT.OK);
      assert.equal(attached.lines.at(-1), reply);
      assert.doesNotMatch(reply, /^Action:/mu);
    } else {
      assert.equal(attached.code, EXIT.CAPACITY);
      assert.equal(attached.lines.at(-2), reply);
      assert.match(attached.lines.at(-1), /^Ready grant line: none after CAPACITY:/u);
      assert.ok(reply.includes(orderDiagnosticMessage('next-action', { variant: 'capacity' })));
    }
  });
}
