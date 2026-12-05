/** Verifies durable one-time admission spending, rejection, and cross-process serialization. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  decodeLaunchAdmissionRecord, encodeLaunchAdmissionCapability, encodeLaunchAdmissionRecord,
  LAUNCH_ADMISSION_MAX_BYTES, LAUNCH_ADMISSION_RECEIPT_BYTES, LAUNCH_ADMISSION_RECEIPT_OFFSET,
  launchAdmissionRecordName, spentLaunchAdmissionReceipt,
} from '../src/home/lib/launch-admission-format.mjs';
import { consumeLaunchAdmission, issueLaunchAdmission } from '../src/home/lib/launch-admission-store.mjs';
import { makeTempTree } from './temp-tree.mjs';

const key = Buffer.alloc(32, 0x17);
const issuedAt = 100_000;
const ttlMs = 300_000;
const expected = {
  executableIdentity: 'executable-id', argv: ['a b'], cwd: 'C:\\work', activationGeneration: 'activation-1',
};
const binding = {
  ...expected,
  repository: 'C:\\repo',
  role: 'codex-build',
  access: 'write',
  orderId: 'order-1',
  taskBytes: Buffer.from([0x00, 0xff]),
  promptBytes: Buffer.from('final prompt', 'utf8'),
  schemaBytes: Buffer.from('schema', 'utf8'),
  carriedInputs: [{ name: 'scope.txt', bytes: Buffer.from('scope', 'utf8') }],
  runDir: 'C:\\runs\\literal\\..\\run-1',
  workerArgv: ['exec', '--model', 'gpt-5.5', '--cd', 'C:\\work'],
  profile: {
    model: 'gpt-5.5', model_source: 'config', effort: 'medium', effort_source: 'request',
    speed: '', speed_source: 'codex default',
  },
  requestAgent: 'codex-review',
  requestTaskFile: 'C:\\original tasks\\request.md',
};

const code = (suffix) => ({ code: `EADMISSION${suffix}` });
const recordPath = (home) => path.join(home, 'state', 'admissions', launchAdmissionRecordName(key));

async function fixture(options = {}) {
  const home = makeTempTree('launch-admission-');
  const capability = await issueLaunchAdmission(home, binding, {
    now: () => issuedAt,
    ttlMs,
    randomBytes(size) {
      assert.equal(size, 32);
      return key;
    },
    ...options,
  });
  const file = recordPath(home);
  const consume = (invocation = expected, now = issuedAt + 1) => (
    consumeLaunchAdmission(home, capability, invocation, { now })
  );
  return { home, file, capability, consume };
}

test('issue creates a pending record and consumption changes just the receipt once', async () => {
  const { home, file, capability, consume } = await fixture();
  assert.equal(capability, encodeLaunchAdmissionCapability(key));
  assert.deepEqual(await fs.readdir(path.dirname(file)), [path.basename(file)]);
  const pending = await fs.readFile(file);
  assert.equal(decodeLaunchAdmissionRecord(pending, key).receipt, 'pending');
  await assert.rejects(issueLaunchAdmission(home, binding, { ttlMs, randomBytes: () => key }), code('WRITE'));
  assert.deepEqual(await fs.readFile(file), pending);

  const snapshot = await consume();
  assert.deepEqual(snapshot, binding);
  assert.deepEqual(snapshot.workerArgv, binding.workerArgv);
  assert.deepEqual(snapshot.profile, binding.profile);
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.argv), true);
  assert.equal(Object.isFrozen(snapshot.carriedInputs[0]), true);
  snapshot.taskBytes.fill(0);
  snapshot.carriedInputs[0].bytes.fill(0);
  assert.deepEqual(snapshot, binding);

  const spent = Buffer.from(pending);
  spentLaunchAdmissionReceipt().copy(spent, LAUNCH_ADMISSION_RECEIPT_OFFSET);
  assert.deepEqual(await fs.readFile(file), spent);
  await assert.rejects(consume(), code('REPLAY'));
  await assert.rejects(issueLaunchAdmission(home, binding, { ttlMs, randomBytes: () => key }), code('WRITE'));
  assert.deepEqual(await fs.readFile(file), spent);
});

test('expiry is exclusive and uses the injected clock with the explicit TTL', async () => {
  const longTtl = await fixture();
  const shortTtl = await fixture({ ttlMs: 42 });
  for (const [{ file, consume }, ttl] of [[longTtl, ttlMs], [shortTtl, 42]]) {
    const record = decodeLaunchAdmissionRecord(await fs.readFile(file), key);
    assert.equal(record.issuedAt, issuedAt);
    assert.equal(record.expiresAt, issuedAt + ttl);
    await assert.rejects(consume(expected, () => issuedAt + ttl), code('EXPIRED'));
    assert.deepEqual(await consume(expected, () => issuedAt + ttl - 1), binding);
  }
});

test('issuance requires an explicit positive safe-integer lifetime', async () => {
  const home = makeTempTree('launch-admission-lifetime-');
  const invalidLifetime = { name: 'RangeError', message: 'Invalid launch admission lifetime' };
  await assert.rejects(issueLaunchAdmission(home, binding), invalidLifetime);
  for (const value of [undefined, null, 0, -1, 0.5, '42', Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(issueLaunchAdmission(home, binding, { ttlMs: value }), invalidLifetime);
  }
  assert.deepEqual(await fs.readdir(home), []);
});

test('malformed, wrong, and deleted capabilities produce the appropriate refusal', async () => {
  const { home, file, capability, consume } = await fixture();
  const malformed = `${capability}=private-marker`;
  await assert.rejects(consumeLaunchAdmission(home, malformed, expected), (error) => {
    assert.equal(error.code, code('CAPABILITY').code);
    assert.equal(error.message.includes(capability), false);
    assert.equal(error.message.includes('private-marker'), false);
    return true;
  });
  const wrong = encodeLaunchAdmissionCapability(Buffer.alloc(32, 0x18));
  await assert.rejects(consumeLaunchAdmission(home, wrong, expected), code('MISSING'));
  await fs.unlink(file);
  await assert.rejects(consume(), code('MISSING'));
  assert.deepEqual(await fs.readdir(path.dirname(file)), []);
});

test('expected executable, argv and cwd compare literally before any spend', async () => {
  const { consume } = await fixture();
  for (const change of [{ executableIdentity: 'other' }, { argv: ['a', 'b'] }, { cwd: 'C:\\work\\.' }]) {
    await assert.rejects(consume({ ...expected, ...change }), code('BINDING'));
  }
  await assert.rejects(consume(null), code('BINDING'));
  assert.deepEqual(await consume(), binding);
});

test('generation is checked after expiry and before invocation matching or spending', async () => {
  const { file, consume } = await fixture();
  const pending = await fs.readFile(file);
  const differentGeneration = { ...expected, activationGeneration: 'activation-2' };
  await assert.rejects(consume(differentGeneration, issuedAt + ttlMs), code('EXPIRED'));
  await assert.rejects(consume(differentGeneration), {
    ...code('GENERATION'), message: 'Launch admission belongs to a different bridge activation',
  });
  await assert.rejects(consume({ ...differentGeneration, argv: ['different'] }), code('GENERATION'));
  await assert.rejects(consume({ ...expected, activationGeneration: undefined }), code('GENERATION'));
  assert.deepEqual(await fs.readFile(file), pending);
  assert.equal(decodeLaunchAdmissionRecord(pending, key).receipt, 'pending');
  const snapshot = await consume({
    ...expected, requestAgent: 'codex-other', requestTaskFile: '/different/request.md',
  });
  assert.deepEqual(snapshot, binding);
  await assert.rejects(consume(), code('REPLAY'));
});

test('a different physical home or authenticated issuer is refused', async () => {
  const { home, file, capability, consume } = await fixture();
  const original = await fs.readFile(file);
  const otherHome = makeTempTree('launch-admission-foreign-');
  const otherFile = recordPath(otherHome);
  await fs.mkdir(path.dirname(otherFile), { recursive: true });
  await fs.copyFile(file, otherFile);
  await assert.rejects(consumeLaunchAdmission(otherHome, capability, expected), code('FOREIGN'));
  assert.deepEqual(await fs.readFile(otherFile), original);

  const decoded = decodeLaunchAdmissionRecord(original, key);
  const foreign = encodeLaunchAdmissionRecord({ ...decoded, issuer: 'different-hook-protocol' }, key);
  await fs.writeFile(recordPath(home), foreign);
  await assert.rejects(consume(), code('FOREIGN'));
  assert.deepEqual(await fs.readFile(file), foreign);
});

test('tampered, mixed, and oversized records fail closed and remain unchanged', async () => {
  const { file, consume } = await fixture();
  const original = await fs.readFile(file);
  const altered = Buffer.from(original);
  altered[altered.indexOf(binding.promptBytes)] ^= 1;
  const mixed = Buffer.from(original);
  mixed[LAUNCH_ADMISSION_RECEIPT_OFFSET] = spentLaunchAdmissionReceipt()[0];
  const thirdValue = Buffer.from(original);
  thirdValue.fill(0, LAUNCH_ADMISSION_RECEIPT_OFFSET, LAUNCH_ADMISSION_RECEIPT_OFFSET + LAUNCH_ADMISSION_RECEIPT_BYTES);
  for (const bytes of [altered, mixed, thirdValue, Buffer.alloc(LAUNCH_ADMISSION_MAX_BYTES + 1)]) {
    await fs.writeFile(file, bytes);
    await assert.rejects(consume(), code('CORRUPT'));
    assert.deepEqual(await fs.readFile(file), bytes);
  }
});

function startConsumer(t) {
  const moduleUrl = new URL('../src/home/lib/launch-admission-store.mjs', import.meta.url);
  const source = `
    import { consumeLaunchAdmission } from ${JSON.stringify(moduleUrl.href)};
    process.once('message', async ({ home, capability, expected, now }) => {
      let result;
      try {
        const snapshot = await consumeLaunchAdmission(home, capability, expected, { now });
        result = { task: snapshot.taskBytes.toString('hex'), orderId: snapshot.orderId };
      } catch (error) {
        result = { code: error.code };
      }
      process.send(result, () => process.exit(0));
    });
    process.send('ready');
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', source], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true,
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const message = async () => {
    const [payload] = await once(child, 'message');
    return payload;
  };
  return {
    ready: message(),
    exit: once(child, 'exit'),
    start(args) {
      const reply = message();
      child.send(args);
      return reply;
    },
  };
}

test('independent processes racing for the same admission return exactly one snapshot', { timeout: 15_000 }, async (t) => {
  const { home, capability, consume } = await fixture();
  const children = [startConsumer(t), startConsumer(t)];
  assert.deepEqual(await Promise.all(children.map(({ ready }) => ready)), ['ready', 'ready']);
  const replies = await Promise.all(children.map(({ start }) => (
    start({ home, capability, expected, now: issuedAt + 1 })
  )));
  assert.deepEqual(replies.filter((reply) => reply.orderId), [{ task: '00ff', orderId: binding.orderId }]);
  assert.deepEqual(replies.filter((reply) => reply.code), [code('REPLAY')]);
  assert.deepEqual(await Promise.all(children.map(({ exit }) => exit)), [[0, null], [0, null]]);
  await assert.rejects(consume(), code('REPLAY'));
});

for (const [phase, inOrder, receipt] of [
  ['write', ['write'], 'pending'],
  ['partial write', ['write', 'write'], 'mixed'],
  ['sync', ['write', 'sync'], 'spent'],
  ['read-back', ['write', 'sync', 'read-back'], 'spent'],
]) {
  test(`consume returns no snapshot when receipt ${phase} fails`, async (t) => {
    const { file, consume } = await fixture();
    const open = fs.open.bind(fs);
    const calls = [];
    const failure = new Error('injected private diagnostic');
    const wrapped = t.mock.method(fs, 'open', async (...args) => {
      const handle = await open(...args);
      if (args[1] !== 'r+') return handle;
      const write = handle.write.bind(handle);
      const sync = handle.sync.bind(handle);
      const read = handle.read.bind(handle);
      handle.write = async (bytes, offset, length, position) => {
        calls.push('write');
        assert.equal(position, LAUNCH_ADMISSION_RECEIPT_OFFSET + offset);
        assert.equal(length, LAUNCH_ADMISSION_RECEIPT_BYTES - offset);
        if (phase === 'write' || (phase === 'partial write' && offset > 0)) throw failure;
        return write(bytes, offset, phase === 'partial write' ? 1 : length, position);
      };
      handle.sync = async () => {
        calls.push('sync');
        if (phase === 'sync') throw failure;
        return sync();
      };
      handle.read = async (bytes, offset, length, position) => {
        if (position === LAUNCH_ADMISSION_RECEIPT_OFFSET) {
          calls.push('read-back');
          if (phase === 'read-back') return { bytesRead: 0, buffer: bytes };
        }
        return read(bytes, offset, length, position);
      };
      return handle;
    });
    await assert.rejects(consume(), (error) => {
      assert.equal(error.code, code('WRITE').code);
      assert.equal(error.message.includes(failure.message), false);
      return true;
    });
    assert.deepEqual(calls, inOrder);
    wrapped.mock.restore();

    const bytes = await fs.readFile(file);
    if (receipt === 'mixed') {
      await assert.rejects(consume(), code('CORRUPT'));
      return;
    }
    assert.equal(decodeLaunchAdmissionRecord(bytes, key).receipt, receipt);
    if (receipt === 'spent') await assert.rejects(consume(), code('REPLAY'));
    else assert.deepEqual(await consume(), binding);
  });
}

test('a platform without a kernel lock refuses issuance and consumption', async () => {
  const home = makeTempTree('launch-admission-unsupported-');
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'unsupported' });
  try {
    await assert.rejects(issueLaunchAdmission(home, binding, { ttlMs }), code('UNSUPPORTED'));
    await assert.rejects(consumeLaunchAdmission(home, encodeLaunchAdmissionCapability(key), expected), code('UNSUPPORTED'));
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
  assert.deepEqual(await fs.readdir(home), []);
});
