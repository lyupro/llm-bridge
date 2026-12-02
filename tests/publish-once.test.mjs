import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { PUBLISH_CONFLICT, publishRunBytesOnce } from '../src/home/lib/publish-once.mjs';
import { withTempTree } from './temp-tree.mjs';

const bytes = Buffer.from([0, 0xff, 0x0a]);
const otherBytes = Buffer.from('different');
const fault = (code) => Object.assign(new Error(code), { code });
const receiptPath = (tree) => path.join(tree, 'settlement.json');

function assertNoTemporary(tree) {
  assert.equal(fs.readdirSync(tree).some((name) => name.endsWith('.tmp')), false);
}

function assertConflict(action, file, cause) {
  assert.throws(action, (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.code, 'EPUBLISHCONFLICT');
    assert.equal(error.code, PUBLISH_CONFLICT);
    assert.ok(error.message.includes(file));
    if (cause !== undefined) assert.equal(error.cause, cause);
    return true;
  });
}

test('publishes the input bytes into an empty attempt directory', async () => {
  await withTempTree('publish-once-', (tree) => {
    const file = receiptPath(tree);
    const result = publishRunBytesOnce(file, bytes);
    assert.equal(result.outcome, 'published');
    assert.equal(typeof result.directoryFlushed, 'boolean');
    if (process.platform === 'win32') assert.equal(result.directoryFlushed, false);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assertNoTemporary(tree);
  });
});

test('an identical publication preserves the existing file', async () => {
  await withTempTree('publish-once-', (tree) => {
    const file = receiptPath(tree);
    publishRunBytesOnce(file, bytes);
    const { ino } = fs.statSync(file, { bigint: true });

    assert.deepEqual(publishRunBytesOnce(file, Buffer.from(bytes)), {
      outcome: 'existing', directoryFlushed: false,
    });
    assert.equal(fs.statSync(file, { bigint: true }).ino, ino);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assertNoTemporary(tree);
  });
});

test('different bytes conflict and leave the winner untouched', async () => {
  await withTempTree('publish-once-', (tree) => {
    const file = receiptPath(tree);
    fs.writeFileSync(file, bytes);
    assertConflict(() => publishRunBytesOnce(file, otherBytes), file);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assertNoTemporary(tree);
  });
});

test('an unreadable winner is also a publication conflict', async (t) => {
  await withTempTree('publish-once-', (tree) => {
    const file = receiptPath(tree);
    fs.writeFileSync(file, bytes);
    const denied = fault('EACCES');
    const readFileSync = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (target, ...args) => {
      if (target === file) throw denied;
      return readFileSync(target, ...args);
    });

    assertConflict(() => publishRunBytesOnce(file, bytes), file, denied);
    assert.deepEqual(readFileSync(file), bytes);
    assertNoTemporary(tree);
  });
});

test('invalid bytes and a missing attempt directory create nothing', async () => {
  await withTempTree('publish-once-', (tree) => {
    assert.throws(() => publishRunBytesOnce(receiptPath(tree), new Uint8Array(bytes)), TypeError);
    assert.throws(() => publishRunBytesOnce(receiptPath(path.join(tree, 'missing')), bytes), {
      code: 'ENOENT',
    });
    assert.deepEqual(fs.readdirSync(tree), []);
  });
});

test('exclusive staging retries a collision and never removes the other temporary', async (t) => {
  await withTempTree('publish-once-', (tree) => {
    const file = receiptPath(tree);
    const openSync = fs.openSync;
    let otherTemporary;
    t.mock.method(fs, 'openSync', (target, flags, ...args) => {
      if (flags === 'wx' && otherTemporary === undefined) {
        otherTemporary = target;
        fs.closeSync(openSync(target, flags, ...args));
      }
      return openSync(target, flags, ...args);
    });

    assert.equal(publishRunBytesOnce(file, bytes).outcome, 'published');
    assert.equal(path.dirname(otherTemporary), tree);
    assert.ok(otherTemporary.endsWith('.tmp'));
    assert.deepEqual(fs.readdirSync(tree).sort(), [path.basename(file), path.basename(otherTemporary)].sort());
    assert.deepEqual(fs.readFileSync(file), bytes);
  });
});

test('a staged-file flush failure prevents installation and removes the temporary', async (t) => {
  await withTempTree('publish-once-', (tree) => {
    const failure = fault('EIO');
    t.mock.method(fs, 'fsyncSync', () => { throw failure; });
    const link = t.mock.method(fs, 'linkSync');

    assert.throws(() => publishRunBytesOnce(receiptPath(tree), bytes), (error) => error === failure);
    assert.equal(link.mock.callCount(), 0);
    assert.deepEqual(fs.readdirSync(tree), []);
  });
});

test('short writes finish and the staged descriptor is flushed and closed before linking', async (t) => {
  await withTempTree('publish-once-', (tree) => {
    const file = receiptPath(tree);
    const writeSync = fs.writeSync;
    const write = t.mock.method(fs, 'writeSync', (descriptor, buffer, offset, length) =>
      writeSync(descriptor, buffer, offset, Math.min(length, 1)));
    const flush = t.mock.method(fs, 'fsyncSync');
    const close = t.mock.method(fs, 'closeSync');
    const linkSync = fs.linkSync;
    t.mock.method(fs, 'linkSync', (temporary, target) => {
      assert.equal(write.mock.callCount(), bytes.length);
      const [descriptor] = write.mock.calls[0].arguments;
      assert.deepEqual(flush.mock.calls.map(({ arguments: args }) => args), [[descriptor]]);
      assert.deepEqual(close.mock.calls.map(({ arguments: args }) => args), [[descriptor]]);
      assert.deepEqual(fs.readFileSync(temporary), bytes);
      linkSync(temporary, target);
    });

    assert.equal(publishRunBytesOnce(file, bytes).outcome, 'published');
    assert.deepEqual(fs.readFileSync(file), bytes);
    assertNoTemporary(tree);
  });
});

test('a link failure propagates without falling back to rename', async (t) => {
  await withTempTree('publish-once-', (tree) => {
    const denied = fault('EPERM');
    t.mock.method(fs, 'linkSync', () => { throw denied; });
    const rename = t.mock.method(fs, 'renameSync', () => assert.fail('Unexpected replacing rename'));

    assert.throws(() => publishRunBytesOnce(receiptPath(tree), bytes), (error) => error === denied);
    assert.equal(rename.mock.callCount(), 0);
    assert.deepEqual(fs.readdirSync(tree), []);
  });
});

test('a failed temporary cleanup cannot replace the conflict error', async (t) => {
  await withTempTree('publish-once-', (tree) => {
    const file = receiptPath(tree);
    fs.writeFileSync(file, bytes);
    const unlink = t.mock.method(fs, 'unlinkSync', () => { throw fault('EPERM'); });

    assertConflict(() => publishRunBytesOnce(file, otherBytes), file);
    assert.equal(unlink.mock.callCount(), 1);
    assert.notEqual(unlink.mock.calls[0].arguments[0], file);
    assert.deepEqual(fs.readFileSync(file), bytes);
  });
});

test('directory flush failure leaves publication visible and Windows skips the flush', async (t) => {
  await withTempTree('publish-once-', (tree) => {
    const file = receiptPath(tree);
    const openSync = fs.openSync;
    const visibleAtFlush = [];
    t.mock.method(fs, 'openSync', (target, flags, ...args) => {
      if (target === tree && flags === 'r') {
        visibleAtFlush.push(fs.existsSync(file));
        throw fault('EIO');
      }
      return openSync(target, flags, ...args);
    });

    assert.deepEqual(publishRunBytesOnce(file, bytes), { outcome: 'published', directoryFlushed: false });
    assert.deepEqual(visibleAtFlush, process.platform === 'win32' ? [] : [true]);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assertNoTemporary(tree);
  });
});

const conflictExit = 17;
const moduleUrl = new URL('../src/home/lib/publish-once.mjs', import.meta.url).href;
const childSource = `
import fs from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { publishRunBytesOnce } from ${JSON.stringify(moduleUrl)};
const [file, start, payload] = process.argv.slice(1);
process.send('ready');
while (!fs.existsSync(start)) await setTimeout(2);
process.disconnect();
try {
  const { outcome } = publishRunBytesOnce(file, Buffer.from(payload, 'hex'));
  if (outcome !== 'published') throw new Error('Unexpected outcome: ' + outcome);
} catch (error) {
  if (error.code !== 'EPUBLISHCONFLICT') throw error;
  process.exitCode = ${conflictExit};
}
`;

function startPublisher(file, start, payload) {
  const args = ['--input-type=module', '-e', childSource, file, start, payload.toString('hex')];
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    timeout: 10_000,
    windowsHide: true,
  });
  const done = once(child, 'close');
  const ready = Promise.race([
    once(child, 'message').then(([message]) => message),
    done.then(([code, signal]) => { throw new Error(`Publisher exited before readiness (${code}, ${signal})`); }),
  ]);
  return { child, ready, done };
}

test('repeated two-process races preserve exactly one winner', async () => {
  for (let race = 0; race < 5; race += 1) {
    await withTempTree('publish-once-race-', async (tree) => {
      const file = receiptPath(tree);
      const start = path.join(tree, 'start');
      const payloads = [bytes, otherBytes];
      const contenders = payloads.map((payload) => startPublisher(file, start, payload));
      try {
        // OW-098 D19: neither publisher can start while its contender is still launching.
        assert.deepEqual(await Promise.all(contenders.map(({ ready }) => ready)), ['ready', 'ready']);
        fs.writeFileSync(start, '');
        const results = await Promise.all(contenders.map(({ done }) => done));
        const codes = results.map(([code, signal]) => {
          assert.equal(signal, null);
          return code;
        });
        assert.deepEqual([...codes].sort((a, b) => a - b), [0, conflictExit]);
        assert.deepEqual(fs.readFileSync(file), payloads[codes.indexOf(0)]);
        assertNoTemporary(tree);
      } finally {
        for (const { child } of contenders) {
          if (child.exitCode === null && child.signalCode === null) child.kill();
        }
        await Promise.allSettled(contenders.map(({ done }) => done));
      }
    });
  }
});
