/** OW-098 D57: Guard protocol and verdict invariants using a transport that never starts processes. */
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { Frames, JobProtocol, MAX_FRAME_BYTES, launchOwnedJob, launchProcessObserver } from './owned-job.mjs';
import { processStatus, verdict } from './qualify-ownership.mjs';

const HELPER = { pid: 42, created: '134260000000000001', status: 'alive' };
const WORKER = { pid: 43, created: '134260000000000002', status: 'alive' };

function fakeTransport() {
  const child = new EventEmitter();
  Object.assign(child, {
    pid: HELPER.pid,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    kill() { this.killed = true; },
  });
  return child;
}

function frame(child, data) {
  child.stdout.write(`${JSON.stringify(data)}\n`);
}

function connect({ timeoutMs = 1_000, deadline = Date.now() + 4_000, ready = true, mode = 'owner' } = {}) {
  const child = fakeTransport();
  const protocol = new JobProtocol(child, { deadline, timeoutMs, mode });
  if (ready) frame(child, { ready: true, process: HELPER, compilerStarts: 1 });
  return { child, protocol };
}

async function exchange(child, protocol, cmd, parameters, result) {
  const outgoing = once(child.stdin, 'data');
  const pending = protocol.request(cmd, parameters);
  const [line] = await outgoing;
  const request = JSON.parse(line);
  assert.equal(request.cmd, cmd);
  frame(child, { id: request.id, result });
  assert.deepEqual(await pending, result);
  return request;
}

test('framing handles a split UTF-8 character, joined lines, CRLF and partial tails', () => {
  const input = Buffer.from('{"name":"я"}\r\n{"id":2}\n{"id":3}', 'utf8');
  const split = input.indexOf(Buffer.from('я')) + 1;
  const frames = new Frames();
  assert.deepEqual([...frames.push(input.subarray(0, split))], []);
  assert.deepEqual([...frames.push(input.subarray(split))], [{ name: 'я' }, { id: 2 }]);
  assert.deepEqual([...frames.push(Buffer.from('\n'))], [{ id: 3 }]);
});

test('frame limit is per line and applies while a line is still incomplete', () => {
  const frame = Buffer.from(`{"x":"${'a'.repeat(MAX_FRAME_BYTES - 8)}"}\n`);
  assert.equal(frame.length, MAX_FRAME_BYTES + 1);
  const frames = new Frames();
  assert.equal([...frames.push(Buffer.concat([frame, frame]))].length, 2);
  assert.deepEqual([...frames.push(Buffer.alloc(MAX_FRAME_BYTES, 97))], []);
  assert.throws(() => [...frames.push(Buffer.from('b'))], /too large/);
});

test('framing rejects malformed JSON, non-object JSON, and invalid UTF-8', () => {
  for (const input of [Buffer.from('bad\n'), Buffer.from([0x22, 0xff, 0x22, 0x0a])]) {
    assert.throws(() => [...new Frames().push(input)], /malformed/);
  }
  for (const input of ['[]\n', 'null\n', '4\n']) {
    assert.throws(() => [...new Frames().push(Buffer.from(input))], /JSON object/);
  }
});

test('legal transitions preserve arguments and creation identities', async () => {
  const { child, protocol } = connect();
  for (const cmd of ['resume', 'kill', 'list', 'observe', 'constructor']) {
    await assert.rejects(protocol.request(cmd), /out of order/);
  }
  const argv = ['two words', 'a "quote"', 'Кириллица', ''];
  const start = await exchange(child, protocol, 'start', { argv }, WORKER);
  assert.deepEqual(start, { argv, cmd: 'start', id: 1 });
  await assert.rejects(protocol.request('start'), /out of order/);
  await exchange(child, protocol, 'list', {}, [WORKER]);
  await exchange(child, protocol, 'resume', {}, null);
  await assert.rejects(protocol.request('resume'), /out of order/);
  await exchange(child, protocol, 'kill', {}, null);
  await exchange(child, protocol, 'list', {}, []);
  await exchange(child, protocol, 'close', {}, null);
  await assert.rejects(protocol.request('list'), /out of order/);
  assert.equal(child.stdin.writableEnded, true);
});

test('command overlap is rejected and the original pending request remains tracked', async () => {
  const { child, protocol } = connect();
  const outgoing = once(child.stdin, 'data');
  const first = protocol.request('start');
  await outgoing;
  await assert.rejects(protocol.request('close'), /out of order/);
  frame(child, { id: 1, result: WORKER });
  assert.deepEqual(await first, WORKER);
});

test('exit immediately rejects the pending request and subsequent commands with its reason', async () => {
  const { child, protocol } = connect();
  const outgoing = once(child.stdin, 'data');
  const pending = protocol.request('start');
  await outgoing;
  child.emit('exit', 124, null);
  await assert.rejects(pending, /absolute deadline expired/);
  await assert.rejects(protocol.request('close'), /absolute deadline expired/);
  assert.equal(child.killed, false);
});

test('restricted language is a distinct startup refusal', async () => {
  const { child, protocol } = connect({ ready: false });
  child.emit('exit', 78, null);
  await assert.rejects(protocol.ready, /restricted-language-mode/);
});

test('startup and command waits time out and close the transport', async () => {
  const startup = connect({ ready: false, timeoutMs: 30 });
  await assert.rejects(startup.protocol.ready, /ready timed out/);
  assert.equal(startup.child.killed, true);
  const command = connect({ deadline: Date.now() + 50 });
  await assert.rejects(command.protocol.request('start'), /start timed out/);
  assert.equal(command.child.stdin.destroyed, true);
  assert.equal(command.child.killed, true);
});

test('a malformed or out-of-sequence response aborts the connection', async () => {
  for (const [response, expected] of [['{bad\n', /malformed/],
    [`${JSON.stringify({ id: 8, result: WORKER })}\n`, /invalid helper reply/]]) {
    const { child, protocol } = connect();
    const outgoing = once(child.stdin, 'data');
    const pending = protocol.request('start');
    await outgoing;
    child.stdout.write(response);
    await assert.rejects(pending, expected);
    assert.equal(child.killed, true);
  }
});

test('observer replies must identify each requested PID and carry exact creation times', async () => {
  const { child, protocol } = connect({ mode: 'observer' });
  await exchange(child, protocol, 'observe', { pids: [WORKER.pid] }, [WORKER]);
  await exchange(child, protocol, 'observe', { pids: [WORKER.pid] },
    [{ pid: WORKER.pid, created: null, status: 'absent', error: 87 }]);
  const pending = protocol.request('observe', { pids: [WORKER.pid] });
  await Promise.resolve();
  frame(child, { id: 3, result: [HELPER] });
  await assert.rejects(pending, /invalid helper reply/);
});

test('platform and absolute deadline refusals happen before a process can start', () => {
  const expected = process.platform === 'win32' ? /future absolute deadline/ : /require Windows/;
  for (const launch of [launchOwnedJob, launchProcessObserver]) {
    assert.throws(() => launch({ deadline: 0, cwd: '' }), expected);
  }
});

test('a verdict requires all observations and preserves an observed failure', () => {
  assert.equal(verdict([true, true]), 'pass');
  assert.equal(verdict([]), 'unknown');
  assert.equal(verdict([true, undefined]), 'unknown');
  assert.equal(verdict([true, null]), 'unknown');
  assert.equal(verdict(Array(1)), 'unknown');
  assert.equal(verdict([null, false]), 'fail');
  assert.equal(verdict([true, false]), 'fail');
});

test('a process must be seen with its creation time before absence or PID reuse proves exit', () => {
  const requestedAt = Date.now();
  const created = ((BigInt(requestedAt) + 11_644_473_600_000n) * 10_000n).toString();
  const ref = { pid: 43, requestedAt, reportedCreation: created };
  const fact = { pid: 43, created, status: 'alive' };
  const reused = { ...fact, created: (BigInt(created) + 1n).toString() };
  const absent = { pid: 43, status: 'absent' };
  assert.equal(processStatus(ref, absent), 'unknown');
  assert.equal(processStatus(ref, reused), 'unknown');
  assert.equal(processStatus(ref, fact), 'alive');
  assert.equal(processStatus(ref, { ...fact, pid: 44 }), 'unknown');
  assert.equal(processStatus(ref, { pid: 43, status: 'unknown' }), 'unknown');
  assert.equal(processStatus(ref, absent), 'gone');
  assert.equal(processStatus(ref, reused), 'gone');
});
