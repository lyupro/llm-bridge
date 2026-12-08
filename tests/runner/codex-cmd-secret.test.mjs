import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { runCodex } from '../../src/home/lib/runner/codex-cmd.mjs';
import { makeTempTree } from '../temp-tree.mjs';

test('runCodex redacts a key from event lines, the final fragment and split stderr', async (t) => {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const root = makeTempTree('codex-cmd-secret-');
  const eventsPath = path.join(root, 'events.jsonl');
  const key = 'fixture-git-read-key-for-this-run';
  const marker = '<git-read-key-redacted>'.padEnd(key.length, '-');
  const line = (value) => `${JSON.stringify({ text: value })}\n`;
  const result = runCodex([], 'fixture', eventsPath, 1, { secrets: [key] });

  child.stdout.write(line(key));
  child.stdout.end(`fragment ${key}`);
  child.stderr.write(`stderr ${key.slice(0, 10)}`);
  child.stderr.end(`${key.slice(10)} tail`);
  child.emit('exit', 0);
  child.emit('close', 0);
  assert.equal((await result).exit, 0);

  const events = fs.readFileSync(eventsPath, 'utf8');
  const stderr = fs.readFileSync(path.join(root, 'stderr.log'), 'utf8');
  assert.ok(!events.includes(key));
  assert.ok(!stderr.includes(key));
  assert.equal(events, `${line(marker)}fragment ${marker}`);
  assert.equal(stderr, `stderr ${marker} tail`);
});
