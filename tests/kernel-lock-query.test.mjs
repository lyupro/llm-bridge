import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { queryKernelLock } from '../src/home/lib/kernel-lock.mjs';

async function queryWithEvents(emit) {
  const socket = new PassThrough({ autoDestroy: false });
  const destroy = socket.destroy.bind(socket);
  let destroys = 0;
  socket.destroy = () => { destroys += 1; return destroy(); };
  const result = await queryKernelLock({
    address: 'fake-address', answerTimeoutMs: 20, parseAnswer: JSON.parse,
    connect: (address) => {
      assert.equal(address, 'fake-address');
      if (emit) queueMicrotask(() => emit(socket));
      return socket;
    },
  });
  assert.equal(destroys, 1);
  return result;
}

test('only an absent listener is free, and a connection timeout is unknown', async () => {
  for (const code of ['ENOENT', 'ECONNREFUSED', 'EACCES']) {
    const error = Object.assign(new Error('injected connection failure'), { code });
    const expected = code === 'EACCES'
      ? { state: 'unknown', holder: null, detail: code }
      : { state: 'free', holder: null };
    assert.deepEqual(await queryWithEvents((socket) => socket.emit('error', error)), expected);
    assert.deepEqual(await queryKernelLock({
      address: 'fake-address', answerTimeoutMs: 500, parseAnswer: JSON.parse,
      connect: () => { throw error; },
    }), expected);
  }
  assert.deepEqual(await queryWithEvents(), {
    state: 'unknown', holder: null, detail: 'Connection timed out',
  });
});

test('an accepted connection stays held without a readable and timely reply', async () => {
  const expected = { state: 'held', holder: null };
  for (const reply of [
    (socket) => socket.emit('end'),
    (socket) => socket.emit('data', Buffer.from('invalid JSON\n', 'utf8')),
    (socket) => socket.emit('close'),
    (socket) => socket.emit('error', Object.assign(new Error('lost connection'), { code: 'ECONNREFUSED' })),
  ]) {
    assert.deepEqual(await queryWithEvents((socket) => {
      socket.emit('connect');
      reply(socket);
    }), expected);
  }
  assert.deepEqual(await queryWithEvents((socket) => socket.emit('connect')), expected);
});

test('a query reads a complete holder answer across chunks and clears its timer', async (t) => {
  const clear = t.mock.method(globalThis, 'clearTimeout');
  const holder = { token: 'réponse' };
  const data = Buffer.from(JSON.stringify(holder) + '\n', 'utf8');
  const split = data.indexOf(0xc3) + 1;
  const result = await queryWithEvents((socket) => {
    socket.emit('connect');
    socket.write(data.subarray(0, split));
    socket.write(data.subarray(split));
  });
  assert.deepEqual(result, { state: 'held', holder });
  assert.equal(clear.mock.callCount(), 1);
});
