import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { runCodex } from '../../src/home/lib/runner/codex-cmd.mjs';
import { sendStdin } from '../../src/home/lib/runner/stdin-send.mjs';
import { withTempTree } from '../temp-tree.mjs';
import { fakeCodexIdentity } from './codex-identity-fixture.mjs';
import { withFakeCodex } from './fake-codex.mjs';

const completed = (buffer) => ({
  status: 'completed',
  stdinSha256: createHash('sha256').update(buffer).digest('hex'),
  bytes: buffer.length,
});
const failed = (error) => ({ status: 'failed', stdinSha256: null, error });
const unknown = { status: 'unknown', stdinSha256: null };
const epipe = Object.assign(new Error('broken pipe'), { code: 'EPIPE' });

function fakeChild(t) {
  const child = new EventEmitter();
  child.pid = 12345;
  child.stdin = new EventEmitter();
  child.stdin.end = t.mock.fn();
  return child;
}

for (const first of ['callback', 'finish']) {
  test(`D29 and D30 keep the exact buffer and require both proofs (${first} first)`, async (t) => {
    const child = fakeChild(t);
    const buffer = Buffer.from([0xff]);
    const send = sendStdin(child, buffer);
    assert.equal(child.stdin.end.mock.callCount(), 1);
    const [written, callback] = child.stdin.end.mock.calls[0].arguments;
    assert.strictEqual(written, buffer);

    const finish = () => child.stdin.emit('finish');
    const proofs = first === 'callback' ? [callback, finish] : [finish, callback];
    proofs[0]();
    assert.equal(await Promise.race([send, 'pending']), 'pending');
    proofs[1]();
    const outcome = await send;
    assert.deepEqual(outcome, completed(buffer));

    child.stdin.emit('error', epipe);
    child.stdin.emit('error', new Error('later pipe error'));
    child.stdin.emit('close');
    child.emit('exit', 9);
    assert.strictEqual(await send, outcome);
  });
}

test('a write callback error fails the send even after finish', async (t) => {
  const child = fakeChild(t);
  const send = sendStdin(child, Buffer.from('prompt'));
  child.stdin.emit('finish');
  const [, callback] = child.stdin.end.mock.calls[0].arguments;
  callback(new Error('write refused'));
  assert.deepEqual(await send, failed('write refused'));
  child.stdin.emit('error', epipe);
  assert.deepEqual(await send, failed('write refused'));
});

test('EPIPE before finish fails the send even after a successful callback', async (t) => {
  const child = fakeChild(t);
  const send = sendStdin(child, Buffer.from('prompt'));
  const [, callback] = child.stdin.end.mock.calls[0].arguments;
  callback();
  child.stdin.emit('error', epipe);
  child.stdin.emit('finish');
  assert.deepEqual(await send, failed('EPIPE'));
});

test('an exception from end becomes a failed send', async (t) => {
  const child = fakeChild(t);
  child.stdin.end.mock.mockImplementation(() => { throw epipe; });
  assert.deepEqual(await sendStdin(child, Buffer.from('prompt')), failed('EPIPE'));
  child.stdin.emit('error', epipe);
});

for (const event of ['close', 'exit']) {
  test(`a premature ${event} settles unknown even if the remaining proof arrives later`, async (t) => {
    const child = fakeChild(t);
    const send = sendStdin(child, Buffer.from('prompt'));
    const [, callback] = child.stdin.end.mock.calls[0].arguments;
    if (event === 'close') {
      callback();
      child.stdin.emit('close');
    } else {
      child.stdin.emit('finish');
      child.emit('exit', 0);
    }

    assert.deepEqual(await send, unknown);
    callback();
    child.stdin.emit('finish');
    child.stdin.emit('error', epipe);
    assert.deepEqual(await send, unknown);
  });
}

test('runCodex passes the same buffer and reports send while its child is still running', { timeout: 5000 }, (t) =>
  withTempTree('codex-stdin-mock-', async (root) => {
    const child = fakeChild(t);
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    t.mock.method(childProcess, 'spawn', () => child);
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

    const buffer = Buffer.from([0xff]);
    const onSendOutcome = t.mock.fn();
    const run = runCodex([], buffer, path.join(root, 'events.jsonl'), null,
      { onSendOutcome, codex: fakeCodexIdentity() });
    const [written, callback] = child.stdin.end.mock.calls[0]?.arguments ?? [];
    callback?.();
    child.stdin.emit('finish');
    await Promise.resolve();
    const notificationsBeforeExit = onSendOutcome.mock.callCount();

    child.emit('exit', 7);
    child.stdout.end();
    child.stderr.end();
    child.emit('close', 7);
    const result = await run;
    assert.strictEqual(written, buffer);
    assert.equal(notificationsBeforeExit, 1);
    assert.equal(onSendOutcome.mock.callCount(), 1);
    assert.strictEqual(result.send, onSendOutcome.mock.calls[0].arguments[0]);
    assert.deepEqual(result.send, completed(buffer));
    assert.equal(result.exit, 7);
  }));

for (const [label, task, expectedHex] of [
  ['binary Buffer', Buffer.from([0xff]), 'ff'],
  ['UTF-8 string', 'café', '636166c3a9'],
]) {
  test(`a real Codex pipe sends a ${label} and preserves completion after nonzero exit`, { timeout: 5000 }, (t) =>
    withFakeCodex(`
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
process.exitCode = Buffer.concat(chunks).toString('hex') === '${expectedHex}' ? 7 : 8;
`, async (root) => {
      const onSendOutcome = t.mock.fn();
      const watchdog = { record: () => onSendOutcome.mock.callCount() };
      const result = await runCodex([], task, path.join(root, 'events.jsonl'), null,
        { onSendOutcome, watchdog, codex: fakeCodexIdentity() });
      assert.equal(result.exit, 7);
      assert.equal(result.watchdog, 1);
      assert.equal(onSendOutcome.mock.callCount(), 1);
      assert.strictEqual(result.send, onSendOutcome.mock.calls[0].arguments[0]);
      assert.deepEqual(result.send, completed(Buffer.from(expectedHex, 'hex')));
    }));
}

test('a failed spawn reports failed with no digest', { timeout: 5000 }, (t) =>
  withTempTree('codex-stdin-spawn-', async (root) => {
    const onSendOutcome = t.mock.fn();
    const result = await runCodex([], 'prompt', path.join(root, 'events.jsonl'), null, {
      cwd: path.join(root, 'missing'),
      onSendOutcome,
      codex: fakeCodexIdentity(),
    });
    assert.equal(result.exit, 1);
    assert.equal(onSendOutcome.mock.callCount(), 1);
    assert.strictEqual(result.send, onSendOutcome.mock.calls[0].arguments[0]);
    assert.deepEqual(result.send, failed('ENOENT'));
  }));

test('a synchronous spawn exception reports failed and still propagates', (t) =>
  withTempTree('codex-stdin-throw-', (root) => {
    const onSendOutcome = t.mock.fn();
    assert.throws(() => runCodex([], 'prompt', path.join(root, 'events.jsonl'), null, {
      cwd: 17,
      onSendOutcome,
      codex: fakeCodexIdentity(),
    }), { code: 'ERR_INVALID_ARG_TYPE' });
    assert.equal(onSendOutcome.mock.callCount(), 1);
    assert.deepEqual(onSendOutcome.mock.calls[0].arguments[0], failed('ERR_INVALID_ARG_TYPE'));
  }));
