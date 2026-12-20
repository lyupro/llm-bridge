/** OW-098 D59: Exercise the wire, refusals, and qualification logic without Windows processes. */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { callWindowsJob } from './windows-job-client.mjs';
import { CASES, distribution, KILL_ON_CLOSE, MAX_FRAME, parseReply, REFUSALS, verdict } from './windows-job-facts.mjs';

process.env.SystemRoot ??= 'C:\\Windows';
const worker = { pid: 1532, created: '134217728000000003' };
const helper = { pid: 1640, created: '134217728000000019' };
const handle = '9007199254740993';
const request = { worker, version: 1, mode: 'setup', challenge: 'a'.repeat(64) };
const metrics = { startupMs: 21, compileMs: 318, nativeMs: 1, cpuMs: 154, compilerCpuMs: 209,
  peakBytes: 27_321_232, processStarts: 2 };
const ready = { status: 'ready', flags: KILL_ON_CLOSE, inheritable: false, member: true, handle };
const answer = (query = request, result = ready) => ({
  version: 1, mode: query.mode, challenge: query.challenge, worker: query.worker, helper, result, metrics,
});
const bytes = (value) => Buffer.from(`${JSON.stringify(value)}\n`);

test('one newline-terminated, versioned record carries the exact worker handle', () => {
  const good = bytes(answer());
  assert.equal(parseReply(good, request, helper.pid).result.handle, handle);
  for (const bad of [good.subarray(0, -1), Buffer.concat([good, good]), Buffer.from([255, 10]),
    Buffer.alloc(MAX_FRAME + 1), Buffer.concat([Buffer.from([239, 187, 191]), good])]) {
    assert.throws(() => parseReply(bad, request, helper.pid));
  }
  assert.throws(() => parseReply(Buffer.from(good.toString().replace('{"version":1', '{"version":0,"version":1')),
    request, helper.pid), /duplicate/);
  for (const [field, value] of Object.entries({ version: 2, mode: 'settle', challenge: 'b'.repeat(64),
    helper: { ...helper, pid: worker.pid }, worker: { ...worker, created: '134217728000000004' },
    metrics: { ...metrics, peakBytes: -1 }, extra: null })) {
    assert.throws(() => parseReply(bytes({ ...answer(), [field]: value }), request, helper.pid), field);
  }
  for (const [field, value] of Object.entries({ handle: Number(handle), flags: KILL_ON_CLOSE | 0x800,
    inheritable: true, member: false })) {
    assert.throws(() => parseReply(bytes(answer(request, { ...ready, [field]: value })), request, helper.pid), field);
  }
  for (const field of Object.keys(answer())) {
    const record = answer();
    delete record[field];
    assert.throws(() => parseReply(bytes(record), request, helper.pid), field);
  }
});

test('settle requires two complete identity-bound counts and preserves negative evidence', () => {
  const settle = { ...request, mode: 'settle', handle, graceMs: 100 };
  const snapshot = { active: 2, total: 17, members: [worker, helper] };
  const empty = { status: 'empty', terminated: [], proof: [snapshot, snapshot] };
  const parse = (result) => parseReply(bytes(answer(settle, result)), settle, helper.pid);
  assert.equal(parse(empty).result.status, 'empty');
  for (const proof of [[snapshot], [snapshot, { ...snapshot, active: 3 }],
    [snapshot, { ...snapshot, total: 18 }], [snapshot, { ...snapshot, members: [worker] }],
    [snapshot, { ...snapshot, members: [worker, { ...helper, created: worker.created }] }]]) {
    assert.throws(() => parse({ ...empty, proof }));
  }
  assert.throws(() => parse({ ...empty, terminated: [worker] }));
  const occupied = { status: 'occupied', terminated: [],
    members: [{ pid: 5000, created: null, error: 'open member for termination (Win32 5)' }] };
  assert.deepEqual(parse(occupied).result, occupied);
  assert.throws(() => parse({ ...occupied, members: [] }));
  assert.throws(() => parse({ ...occupied, members: [{ ...occupied.members[0], pid: helper.pid }] }));
  assert.equal(parse({ status: 'unknown', terminated: [], reason: 'job listing changed' }).result.reason, 'job listing changed');
});

function transport(send, spawnCheck = () => {}) {
  const child = new EventEmitter();
  child.pid = helper.pid;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exit = (code = 0, signal = null) => {
    child.emit('exit', code, signal);
    child.emit('close', code, signal);
  };
  child.kill = () => { child.killed = true; queueMicrotask(() => child.exit(null, 'SIGTERM')); };
  const chunks = [];
  child.stdin.on('data', (chunk) => chunks.push(chunk));
  child.stdin.on('end', () => send(child, JSON.parse(Buffer.concat(chunks))));
  return { child, start: (...args) => { spawnCheck(...args); return child; } };
}

const cwd = 'C:\\disposable';
const invoke = (start, input = { worker, mode: 'setup' }, ms = 500) =>
  callWindowsJob(input, { cwd, deadline: Date.now() + ms, start });

test('setup waits for exit and stream closure and uses a fresh private challenge', async () => {
  const challenges = [];
  for (let i = 0; i < 2; i++) {
    let replyWritten;
    const written = new Promise((resolve) => { replyWritten = resolve; });
    const { start, child } = transport((child, query) => {
      challenges.push(query.challenge);
      const record = bytes(answer(query));
      child.stdout.write(record.subarray(0, 100));
      child.stdout.write(record.subarray(100));
      replyWritten();
    }, (_command, args, options) => {
      assert.equal(options.windowsHide, true);
      assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
      assert(!args.some((arg) => arg.includes(worker.created)));
    });
    let done = false;
    const result = invoke(start).then((value) => { done = true; return value; });
    await written;
    assert.equal(done, false);
    child.emit('exit', 0, null);
    await Promise.resolve();
    assert.equal(done, false);
    child.emit('close', 0, null);
    assert.equal((await result).result.handle, handle);
  }
  assert.notEqual(challenges[0], challenges[1]);
});

const refusals = {
  'stale creation identity': [(child) => { child.stderr.write('worker creation identity mismatch'); child.exit(65); }, /creation identity/],
  'wrong PID': [(child) => { child.stderr.write('open worker (Win32 87)'); child.exit(65); }, /open worker/],
  'wrong challenge': [(child, query) => { child.stdout.write(bytes(answer({ ...query, challenge: 'f'.repeat(64) }))); child.exit(); }, /invalid helper record/],
  truncated: [(child, query) => { child.stdout.write(bytes(answer(query)).subarray(0, -1)); child.exit(); }, /incomplete/],
  killed: [(child, query) => { child.stdout.write(bytes(answer(query))); child.exit(null, 'SIGKILL'); }, /SIGKILL/],
  hung: [() => {}, /timed out/],
  'hung after reply': [(child, query) => { child.stdout.write(bytes(answer(query))); }, /timed out/],
  'hung streams after exit': [(child, query) => { child.stdout.write(bytes(answer(query))); child.emit('exit', 0, null); }, /timed out/],
  'exit without a record': [(child) => child.exit(), /incomplete/],
  'closed without exit': [(child) => child.emit('close', 0, null), /no exit/],
  'unexpected exit with good record': [(child, query) => { child.stdout.write(bytes(answer(query))); child.exit(5); }, /exited unexpectedly/],
  'restricted language mode': [(child) => child.exit(78), /FullLanguage/],
  'oversize output': [(child) => child.stdout.write(Buffer.alloc(MAX_FRAME + 1)), /too large/],
  'process error': [(child) => { child.emit('error', new Error('spawn denied')); child.emit('close'); }, /spawn denied/],
  'pipe error': [(child) => child.stdin.emit('error', new Error('closed pipe')), /closed pipe/],
};
for (const [name, [send, reason]] of Object.entries(refusals)) {
  test(`client refuses ${name} before workload admission`, async () => {
    const { start, child } = transport(send);
    let workload = false;
    await assert.rejects(invoke(start, undefined, name.startsWith('hung') ? 30 : 500)
      .then(() => { workload = true; }), reason);
    assert.equal(workload, false);
    if (['hung', 'hung after reply', 'oversize output', 'pipe error'].includes(name)) assert.equal(child.killed, true);
  });
}

test('preflight rejects invalid parameters and synchronous process-start failures', async () => {
  const never = () => assert.fail('invalid request must never spawn');
  await assert.rejects(invoke(never, { mode: 'setup', worker: { ...worker, pid: 0 } }), /invalid request|invalid job helper request/);
  await assert.rejects(invoke(never, { mode: 'settle', worker, handle, graceMs: 10_001 }), /invalid job helper request/);
  await assert.rejects(invoke(never, undefined, -1), /future deadline/);
  await assert.rejects(callWindowsJob({ mode: 'setup', worker }, { cwd: '.', deadline: Date.now() + 500, start: never }), /absolute/);
  await assert.rejects(invoke(() => { throw new Error('spawn refused'); }), /spawn refused/);
});

test('verdicts preserve unavailable evidence and detected boundary violations', () => {
  const gone = [{ state: 'gone' }];
  const alive = [{ state: 'alive' }];
  const admission = { worker, setup: answer(), enrollment: ready, helperAfter: gone[0] };
  const settled = { result: { status: 'empty', terminated: [] } };
  const writes = { after: 12, later: 12, grew: true, retained: true };
  const death = { workerExit: { signal: 'SIGKILL' }, before: alive, after: gone, deathDelayMs: 120, writes };
  const overlap = { writer: 'alive', helper: 'alive' };
  const cases = {
    setup: admission,
    chain: { chain: { before: Array(3).fill({ member: true, state: 'alive' }),
      pipes: { code: 0, stdout: 1, stderr: 1, stdin: 1 }, parentsGone: true, after: { member: true, state: 'alive' } } },
    'clean-end': { after: gone, settle: settled },
    leftovers: { before: alive, after: gone, workerAfter: alive[0], writes, settle: settled },
    'birth-race': { race: { countBefore: 1, countAfter: 3, late: 0 }, after: gone, settle: settled },
    'same-name': { names: { worker: true, helper: true }, nameTargets: [worker, helper], after: gone, workerAfter: alive[0],
      settle: { result: { status: 'empty', terminated: [worker, helper] } } },
    'cannot-end': { restriction: { denied: true, naturalExpiry: true }, after: alive, expired: gone,
      settle: { result: { status: 'occupied' } } },
    'worker-death': death,
    'worker-death-during-settle': { ...death, overlap, pinned: { at: 2 },
      beforeKill: [{ state: 'alive', at: 3 }, { state: 'alive', at: 3 }], helperEnd: { at: 4 }, settleDeadline: 5 },
    'leaked-handle': { ...death, overlap, helperEnd: { code: 0 } },
    refusals: { refusals: Object.fromEntries(REFUSALS.map((name) =>
      [name, { refused: true, helperEnded: true, workload: false, elapsedMs: 12, boundMs: 45 }])) },
    nested: { ...admission, outer: { before: ready, after: ready } },
    load: { bounded: Array(5).fill({ chain: true, setup: { ...metrics, wallMs: 500 }, settle: { ...metrics, wallMs: 480 } }),
      plain: Array(5).fill({ chain: true, processStarts: 3, wallMs: 60 }) },
  };
  for (const name of CASES) {
    assert.deepEqual(verdict(name, cases[name]), { status: 'PASS' }, name);
    assert.equal(verdict(name, { ...cases[name], error: 'observer unavailable' }).status, 'UNKNOWN', name);
    assert.notEqual(verdict(name, {}).status, 'PASS', name);
  }
  assert.equal(verdict('birth-race', { ...cases['birth-race'], race: { countBefore: 1, countAfter: 3, late: 1 } }).status, 'FAIL');
  assert.equal(verdict('cannot-end', { ...cases['cannot-end'], settle: settled }).status, 'FAIL');
  const during = (change) => verdict('worker-death-during-settle', { ...cases['worker-death-during-settle'], ...change }).status;
  assert.equal(during({ overlap: { helper: 'alive', writer: 'gone' } }), 'PASS');
  assert.equal(during({ overlap: { helper: 'alive', writer: 'unknown' } }), 'FAIL');
  assert.equal(during({ helperEnd: { at: 6 } }), 'FAIL');
  assert.equal(during({ after: alive }), 'FAIL');
  const leaked = (writer, retained) => verdict('leaked-handle', { ...cases['leaked-handle'],
    overlap: { helper: 'alive', writer }, writes: { ...writes, retained } }).status;
  assert.deepEqual([leaked('gone', false), leaked('gone', true), leaked('alive', false), leaked('unknown', false)],
    ['PASS', 'FAIL', 'FAIL', 'FAIL']);
  assert.equal(verdict('nested', { outer: { before: ready }, innerRefusal: { stage: 'assign worker', exited: true } }).status, 'PASS');
  assert.deepEqual(distribution([4, 1, 7, 5, 6]), { min: 1, median: 5, max: 7 });
  assert.equal(distribution([NaN]), null);
});

test('production helper uses unnamed handles and never terminates the whole job', () => {
  const source = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
  const ps = source('./windows-job-helper.ps1');
  const native = source('./windows-job-native.cs');
  assert.match(ps, /param\(\[long\]\$Deadline\)\s+if .*FullLanguage.*exit 78/);
  assert.doesNotMatch(ps + native, /OpenJobObject|TerminateJobObject/i);
  assert.match(native, /CreateJobObject\(IntPtr.Zero, null\)/);
  assert.match(native, /object Settle\([\s\S]+RequireTrusted[\s\S]+\n\s+EndOwnConsole\(job\);[\s\S]+List\(job, budget/);
  assert.match(native, /if \(!Live\(process\) \|\| !Member\(process, job\)\) return null;[\s\S]+TerminateProcess\(process, 1\)/);
});
