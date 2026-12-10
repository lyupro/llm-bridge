/** Guards Plan_85 D41 observation at the live event-log boundary. */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { runCodex } from '../../src/home/lib/runner/codex-cmd.mjs';
import { MAX_LOG } from '../../src/home/lib/runner/git-state.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

function fixture(t) {
  const root = makeTempTree('event-line-observer-');
  t.after(() => removeTempTree(root));
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  const eventsPath = path.join(root, 'events.jsonl');
  return {
    child,
    run: (options) => runCodex([], 'fixture', eventsPath, 1, options),
    async finish(result) {
      child.stdout.end();
      child.stderr.end();
      child.emit('exit', 0);
      child.emit('close', 0);
      assert.equal((await result).exit, 0);
      return fs.readFileSync(eventsPath, 'utf8');
    },
  };
}

test('the observer receives complete raw buffers before masking and never receives a tail', async (t) => {
  const f = fixture(t);
  const key = 'fixture-git-read-key-for-this-run';
  const mask = '<git-read-key-redacted>'.padEnd(key.length, '-');
  const observations = [];
  const losses = [];
  const result = f.run({ secrets: [key], lineObserver: {
    observeLine(line) {
      assert.ok(Buffer.isBuffer(line));
      observations.push(line.toString('utf8'));
    },
    noteCaptureLoss: (reason) => losses.push(reason),
  } });
  f.child.stdout.write(`{"key":"${key.slice(0, 10)}`);
  assert.deepEqual(observations, []);
  f.child.stdout.write(`${key.slice(10)}"}\r\n{}\nfragment ${key}`);

  assert.equal(await f.finish(result), `{"key":"${mask}"}\r\n{}\nfragment ${mask}`);
  assert.deepEqual(observations, [`{"key":"${key}"}\r\n`, '{}\n']);
  assert.deepEqual(losses, ['unterminated-tail']);
});

for (const complete of [true, false]) {
  test(`the event budget signals one loss and suppresses a dropped ${complete ? 'line' : 'fragment'}`, async (t) => {
    const f = fixture(t);
    const observations = [];
    const losses = [];
    const result = f.run({ lineObserver: {
      observeLine: (line) => observations.push(line.length),
      noteCaptureLoss: (reason) => losses.push(reason),
    } });
    f.child.stdout.write('{}\n');
    const oversized = Buffer.alloc(MAX_LOG);
    if (complete) oversized[oversized.length - 1] = 0x0a;
    f.child.stdout.write(oversized);
    f.child.stdout.write('dropped\n');

    assert.equal(await f.finish(result), '{}\n');
    assert.deepEqual(observations, [3]);
    assert.deepEqual(losses, ['event-log-budget']);
  });
}

test('logging continues when observation and loss notification throw', async (t) => {
  const f = fixture(t);
  const observations = [];
  const losses = [];
  const result = f.run({ lineObserver: {
    observeLine(line) {
      observations.push(line.toString('utf8'));
      if (observations.length === 1) throw new Error('observeLine failed');
    },
    noteCaptureLoss(reason) {
      losses.push(reason);
      throw new Error('noteCaptureLoss failed');
    },
  } });
  f.child.stdout.write('first\nsecond\n');

  assert.equal(await f.finish(result), 'first\nsecond\n');
  assert.deepEqual(observations, ['first\n', 'second\n']);
  assert.deepEqual(losses, ['observer-error']);
});
