/** OW-098 D57: Check trial gates, attribution, expiry and the shipped worker contract in process. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { codexArgs } from '../../src/home/lib/runner/codex-args.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { makeOrder, paidFixtureParent, parseTrialArgs } from './survival-launch.mjs';
import { codexIdentity, parseWrites, pipeHolders, survivalVerdict, writerMembership } from './survival-verdict.mjs';
import { RETURN_FILE, runOrder, validateOrder } from './survival-worker.mjs';
import { MAX_WRITER_MS, writeUntil, writerLifetime, writerPaths } from './survival-writer.mjs';

const CASE = ['--case', 'worker-death'];
const MARKER = 'a52d7591-c078-427b-9cf1-ab1c51912c38';
const CASE_TIME = 1_000;
const time = (ms) => String((11_644_473_600_000n + BigInt(ms)) * 10_000n);

test('only worker death with an explicit mode can pass argument parsing', () => {
  for (const argv of [
    [], ['--fake'], [...CASE], [...CASE, '--paid'], [...CASE, '--fixture-parent', 'p'],
    [...CASE, '--fake', '--paid', '--fixture-parent', 'p'], [...CASE, '--fake', '--fixture-parent', 'p'],
    [...CASE, '--paid', '--fixture-parent'], [...CASE, '--fake', '--fake'],
    [...CASE, '--fake', '--unknown'], ['--case', 'other', '--fake'], ['--case', '--fake'],
    [...CASE, '--fake', ...CASE],
  ]) assert.throws(() => parseTrialArgs(argv, {}), undefined, argv.join(' '));
  assert.deepEqual(parseTrialArgs([...CASE, '--fake'], {}), { mode: 'fake' });
  assert.deepEqual(parseTrialArgs(['--paid', '--fixture-parent', 'dir', ...CASE], {}),
    { mode: 'paid', fixtureParent: 'dir' });
  for (const indicator of ['NODE_TEST_CONTEXT', 'llm_bridge_test_tmp', 'LLM_BRIDGE_TEST_CODEX']) {
    for (const mode of [['--fake'], ['--paid', '--fixture-parent', 'dir']]) {
      assert.throws(() => parseTrialArgs([...CASE, ...mode], { [indicator]: '' }), /outside the test suite/);
    }
  }
});

test('the paid fixture refuses relative, missing, non-directory and temporary paths', () => {
  assert.throws(() => paidFixtureParent('relative', {}), /absolute/);
  assert.throws(() => paidFixtureParent(join(tmpdir(), `absent-${MARKER}`), {}), { code: 'ENOENT' });
  assert.throws(() => paidFixtureParent(process.execPath, {}), /must be a directory/);
  assert.throws(() => paidFixtureParent(tmpdir(), {}), /outside system temp/);
});

function orderFixture() {
  return makeOrder({
    repo: resolve('fixture repo'), evidence: resolve('fixture evidence'), marker: MARKER, expiry: 10_000,
    codex: { executable: resolve('fixture codex.cmd'), versionLine: 'fixture' },
    profile: { model: '', effort: 'medium', speed: '' }, isolationFlags: ['-c', 'agents.enabled=false'],
  });
}

test('the order freezes build inputs and rejects missing or overlapping workspace and evidence', () => {
  const order = orderFixture();
  assert.deepEqual(validateOrder(JSON.parse(JSON.stringify(order))), order);
  assert.equal(order.version, 1);
  assert.equal(order.case, 'worker-death');
  assert.ok(order.prompt.includes(MARKER) && order.prompt.includes(String(order.expiry)));
  for (const patch of [
    { version: 2 }, { case: 'deadline' }, { prompt: '' }, { marker: 'bad' }, { expiry: '10000' },
    { evidence: order.repo }, { evidence: join(order.repo, 'child') }, { repo: join(order.evidence, 'child') },
    { codex: { ...order.codex, executable: 'codex' } }, { isolationFlags: undefined },
    { profile: { ...order.profile, effort: '' } },
  ]) assert.throws(() => validateOrder({ ...order, ...patch }), /Invalid survival trial order/);
});

test('the worker sends exactly codexArgs and records the returned object before any further work', async () => {
  const order = orderFixture();
  const returned = { exit: 2, stdioDrained: false, elapsedMs: 42, nested: { check: 'kept' } };
  const actions = [];
  const result = await runOrder(order, {
    run: async (...args) => { actions.push(['run', ...args]); return returned; },
    write: (...args) => { actions.push(['write', ...args]); },
  });
  const expected = codexArgs({ agent: 'codex-build', repo: order.repo }, order.evidence, false,
    order.profile, order.isolationFlags);
  assert.equal(result, returned);
  assert.deepEqual(actions, [
    ['run', expected, order.prompt, join(order.evidence, 'events.jsonl'), 0, { cwd: order.repo, codex: order.codex }],
    ['write', join(order.evidence, RETURN_FILE), JSON.stringify(returned), 'utf8'],
  ]);
  assert.equal(expected[expected.indexOf('--sandbox') + 1], 'workspace-write');
  assert.equal(expected[expected.indexOf('--output-schema') + 1], join(order.evidence, 'schema.json'));
  assert.equal(expected[expected.indexOf('-o') + 1], join(order.evidence, 'result.json'));
});

test('the writer refuses expired or overlong orders and stops appending at its absolute expiry', async () => {
  assert.equal(writerLifetime(1_000 + MAX_WRITER_MS, 1_000), MAX_WRITER_MS);
  for (const expiry of [999, 1_000, 1_000 + MAX_WRITER_MS + 1, NaN]) {
    assert.throws(() => writerLifetime(expiry, 1_000), /within the writer limit/);
  }
  const repo = makeTempTree('d57-writer-');
  const expiry = Date.now() + 200;
  await writeUntil(repo, MARKER, expiry);
  const files = writerPaths(repo, MARKER);
  const identity = JSON.parse(readFileSync(files.identity, 'utf8'));
  const content = readFileSync(files.log, 'utf8');
  assert.equal(identity.pid, process.pid);
  assert.equal(identity.expiry, expiry);
  const writes = parseWrites(content, identity);
  assert.ok(writes.length >= 1);
  assert.ok(writes.every(({ at }) => at < expiry));
  await assert.rejects(writeUntil(repo, MARKER, Date.now() + 800), { code: 'EEXIST' });
  assert.equal(readFileSync(files.log, 'utf8'), content);
});

const worker = { pid: 100, image: 'C:\\node.exe', created: time(100), status: 'exited', exited: time(CASE_TIME), exitCode: 1 };
const cli = { pid: 101, image: 'C:\\codex.exe', created: time(110), status: 'exited', exited: time(1_005), exitCode: 0 };
const writer = { pid: 102, image: 'C:\\node.exe', created: time(120), status: 'exited', exited: time(1_010), exitCode: 0 };
const last = { sequence: 3, at: 955, pid: writer.pid };
const idle = { stable: true, members: [], unknown: [] };
const gone = {
  ready: { writeCount: 3 }, workerExit: worker, expiry: 5_000, observationEnd: 2_000, clocksStable: true,
  codexObservedAlive: false, trace: { complete: true, activeProcesses: 0, entries: [worker, cli, writer] },
  writes: [last], last, writerInJob: true, writerAtCutoff: writer, afterPipes: idle,
};

test('one attributable post-exit write wins even with incomplete trace or unknown membership', () => {
  const after = { sequence: 4, at: 1_033, pid: writer.pid };
  const facts = { ...gone, trace: { complete: false, entries: [worker] }, writes: [last, after], writerInJob: 'unknown' };
  const result = survivalVerdict(facts);
  assert.equal(result.outcome, 'writer-survived');
  assert.deepEqual(result.lastBefore, last);
  assert.deepEqual(result.lastAfter, after);
  assert.equal(survivalVerdict({ ...facts, ready: null }).outcome, 'inconclusive');
  assert.equal(survivalVerdict({ ...facts, ready: { writeCount: 2 } }).outcome, 'inconclusive');
  assert.equal(survivalVerdict({ ...facts, workerExit: null }).outcome, 'inconclusive');
  assert.equal(survivalVerdict({ ...facts, clocksStable: false }).outcome, 'inconclusive');
  assert.equal(survivalVerdict({ ...facts, writes: [last, { ...after, at: 1_032 }] }).outcome, 'inconclusive');
  assert.equal(survivalVerdict({ ...facts, writes: [last, { ...after, at: 2_001 }] }).outcome, 'inconclusive');
  assert.equal(survivalVerdict({ ...facts, expiry: after.at }).outcome, 'inconclusive');
  assert.equal(survivalVerdict({ ...facts, writes: [last, { ...after, sequence: 3 }] }).outcome, 'inconclusive');
});

test('Codex survival requires a proved worker exit and a positive liveness witness', () => {
  const facts = { ...gone, codexObservedAlive: true, trace: { complete: false, entries: [worker] } };
  assert.equal(survivalVerdict(facts).outcome, 'codex-survived');
  assert.equal(survivalVerdict({ ...facts, codexObservedAlive: false }).outcome, 'inconclusive');
  assert.equal(survivalVerdict({ ...facts, workerExit: null }).outcome, 'inconclusive');
});

test('independent absence bounds exit when the trace misses the kernel timestamp', () => {
  const bounded = {
    ...gone, workerExit: { pid: worker.pid, killRequestedAt: 990, observedGoneBy: 1_015 },
    trace: { complete: false, entries: [] },
  };
  const after = { sequence: 4, at: 1_048, pid: writer.pid };
  const result = survivalVerdict({ ...bounded, writes: [last, after] });
  assert.equal(result.exitAt, null);
  assert.deepEqual(result.exitBounds, { earliest: 990, latest: 1_015 });
  assert.equal(result.outcome, 'writer-survived');
  assert.equal(survivalVerdict({ ...bounded, writes: [last, { ...after, at: 1_047 }] }).outcome, 'inconclusive');
});

test('gone requires completed trace and pipe evidence, and excludes expiry or forced cleanup', () => {
  assert.equal(survivalVerdict(gone).outcome, 'codex-and-writer-gone');
  for (const patch of [
    { writerInJob: false }, { writerInJob: 'unknown' }, { writes: null }, { afterPipes: null },
    { afterPipes: { ...idle, unknown: [writer.pid] } }, { afterPipes: { ...idle, stable: false } },
    { trace: { ...gone.trace, complete: false } }, { trace: { ...gone.trace, activeProcesses: 1 } },
    { trace: { ...gone.trace, entries: [worker, cli] } },
    { expiry: 1_010 }, { observationEnd: 1_004 }, { writerAtCutoff: { ...writer, status: 'alive' } },
    { writes: [last, { ...last, sequence: 4, at: 998 }] },
  ]) assert.equal(survivalVerdict({ ...gone, ...patch }).outcome, 'inconclusive', JSON.stringify(patch));
});

test('the marked log only attributes complete sequential records for the prepared writer', () => {
  const identity = { marker: MARKER, pid: writer.pid, startedAt: 700, expiry: 2_000 };
  const log = `${MARKER} 1 800\n`;
  assert.deepEqual(parseWrites(log + MARKER, identity), [{ sequence: 1, at: 800, pid: writer.pid }]);
  for (const row of [`other 2 900\n`, `${MARKER} 3 900\n`, `${MARKER} 2 799\n`, `${MARKER} 2 2000\n`]) {
    assert.equal(parseWrites(log + row, identity), null);
  }
});

test('job membership uses creation identity and reports denied access as unknown', () => {
  const record = { pid: writer.pid, processStartedAt: 120 };
  const empty = { complete: true, entries: [], members: [] };
  const live = { ...writer, status: 'alive' };
  assert.equal(writerMembership(record, { ...empty, entries: [writer] }, null), true);
  assert.equal(writerMembership(record, empty, live), false);
  assert.equal(writerMembership(record, { ...empty, complete: false }, live), 'unknown');
  assert.equal(writerMembership(record, empty, { pid: writer.pid, status: 'unknown' }), 'unknown');
  assert.equal(writerMembership(record, empty, { ...live, created: time(999) }), 'unknown');
});

test('Codex ancestry identifies the native-like process behind the shell and npm node shim', () => {
  const command = { pid: 103, parentPid: worker.pid, created: time(101), image: 'C:\\Windows\\cmd.exe' };
  const shim = { pid: 104, parentPid: command.pid, created: time(102), image: 'C:\\node.exe' };
  const native = { ...writer, parentPid: shim.pid };
  const facts = {
    trace: { entries: [native, shim, worker, command] }, mode: 'fake', worker, node: 'C:\\node.exe', shim: command.image,
    native: { pid: native.pid, parentPid: native.parentPid, processStartedAt: 120 },
  };
  assert.deepEqual(codexIdentity(facts), { native, wrapper: command });
  assert.equal(codexIdentity({ ...facts, native: { ...facts.native, parentPid: command.pid } }), null);
  assert.equal(codexIdentity({ ...facts, trace: { entries: [native, worker, command] } }), null);
});

test('paid Codex is the outermost native process, and two independent ones stay ambiguous', () => {
  const command = { pid: 103, parentPid: worker.pid, created: time(101), image: 'C:\\Windows\\cmd.exe' };
  const shim = { pid: 104, parentPid: command.pid, created: time(102), image: 'C:\\node.exe' };
  const native = { pid: 105, parentPid: shim.pid, created: time(103), image: 'C:\\codex.exe' };
  const shell = { pid: 106, parentPid: native.pid, created: time(104), image: 'C:\\powershell.exe' };
  const helper = { pid: 107, parentPid: shell.pid, created: time(105), image: 'C:\\codex.exe' };
  const facts = (entries) => ({ trace: { entries }, mode: 'paid', worker, node: 'C:\\node.exe', shim: command.image });
  const chain = [worker, command, shim, native, shell];
  assert.deepEqual(codexIdentity(facts([...chain, helper])), { native, wrapper: command });
  assert.equal(codexIdentity(facts([...chain, { ...helper, parentPid: shim.pid }])), null);
});

test('pipe evidence follows inherited endpoints and retains nonstandard handles in a matched group', () => {
  const held = { pid: cli.pid, stdout: true, stderr: false, handles: 1 };
  const extra = { pid: writer.pid, stdout: false, stderr: false, handles: 1 };
  const before = { ...idle, members: [worker, cli], groups: [[{ ...held, pid: worker.pid }, held]] };
  const after = { ...idle, members: [cli, writer], groups: [[held, extra]] };
  assert.deepEqual(pipeHolders(before, after, worker), {
    stdout: { holders: [held, extra], coverageComplete: false }, stderr: null,
  });
  assert.deepEqual(pipeHolders(before, { ...after, members: [{ ...cli, created: time(900) }, writer] }, worker), {
    stdout: { holders: [], coverageComplete: false }, stderr: null,
  });
});
