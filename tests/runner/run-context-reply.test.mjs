import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import {
  adoptRun, emitReply, REPLY_OUTCOME, replyProvenFor, setRun, setWorkerDir,
} from '../../src/home/lib/runner/run-context.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

function makeRunDir(t) {
  const dir = makeTempTree('run-context-reply-');
  t.after(() => removeTempTree(dir));
  return dir;
}

afterEach(() => {
  setWorkerDir(null);
  setRun(null, null);
});

test('reply outcomes are frozen', () => {
  assert.ok(Object.isFrozen(REPLY_OUTCOME));
  assert.deepEqual(REPLY_OUTCOME, {
    CONSOLE: 'console',
    PUBLISHED: 'published',
    EXISTING: 'existing',
    FAILED: 'failed',
  });
});

test('worker publishes UTF-8 reply bytes once and preserves them on replay or conflict', (t) => {
  const dir = makeRunDir(t);
  const replyFile = path.join(dir, 'reply.txt');
  const reply = 'Résumé\nready 🚀';
  const expected = Buffer.from(`${reply}\n`, 'utf8');
  setWorkerDir(dir);

  assert.deepEqual(emitReply(reply), { outcome: 'published' });
  assert.equal(replyProvenFor(dir), true);
  assert.deepEqual(fs.readFileSync(replyFile), expected);
  assert.deepEqual(emitReply(reply), { outcome: 'existing' });
  assert.deepEqual(fs.readFileSync(replyFile), expected);
  assert.deepEqual(emitReply('different reply'), { outcome: 'failed', code: 'EPUBLISHCONFLICT' });
  assert.deepEqual(fs.readFileSync(replyFile), expected);
  assert.equal(replyProvenFor(dir), true);
});

test('only an identical publication attempt proves an existing reply for the worker', (t) => {
  const dir = makeRunDir(t);
  fs.writeFileSync(path.join(dir, 'reply.txt'), 'existing reply\n', 'utf8');
  setWorkerDir(dir);

  assert.equal(replyProvenFor(dir), false);
  assert.deepEqual(emitReply('other reply'), { outcome: 'failed', code: 'EPUBLISHCONFLICT' });
  assert.equal(replyProvenFor(dir), false);
  assert.deepEqual(emitReply('existing reply'), { outcome: 'existing' });
  assert.equal(replyProvenFor(dir), true);
});

test('worker reports a missing run directory without creating anything', (t) => {
  const root = makeRunDir(t);
  setWorkerDir(path.join(root, 'missing'));

  assert.deepEqual(emitReply('reply'), { outcome: 'failed', code: 'ENOENT' });
  assert.equal(replyProvenFor(path.join(root, 'missing')), false);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('worker reports a link failure without an error code', (t) => {
  const dir = makeRunDir(t);
  setWorkerDir(dir);
  t.mock.method(fs, 'linkSync', () => { throw new Error('link failed'); });

  assert.deepEqual(emitReply('reply'), { outcome: 'failed', code: null });
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('worker cannot prove an existing reply was saved when reading it fails', (t) => {
  const dir = makeRunDir(t);
  const replyFile = path.join(dir, 'reply.txt');
  setWorkerDir(dir);
  assert.deepEqual(emitReply('reply'), { outcome: 'published' });
  const readFile = t.mock.method(fs, 'readFileSync', () => {
    throw Object.assign(new Error('read failed'), { code: 'EACCES' });
  });

  assert.deepEqual(emitReply('reply'), { outcome: 'failed', code: 'EPUBLISHCONFLICT' });
  readFile.mock.restore();
  assert.deepEqual(fs.readFileSync(replyFile), Buffer.from('reply\n', 'utf8'));
});

test('worker publishes a single newline for an empty reply', (t) => {
  const dir = makeRunDir(t);
  setWorkerDir(dir);

  assert.deepEqual(emitReply(''), { outcome: 'published' });
  assert.deepEqual(fs.readFileSync(path.join(dir, 'reply.txt')), Buffer.from('\n', 'utf8'));
});

test('worker publishes its reply only in the adopted child run', (t) => {
  const parent = makeRunDir(t);
  const child = path.join(parent, 'child');
  fs.mkdirSync(child);
  setWorkerDir(parent);
  adoptRun(child, 'codex-scout');

  assert.deepEqual(emitReply('child reply'), { outcome: 'published' });
  assert.deepEqual(fs.readFileSync(path.join(child, 'reply.txt')), Buffer.from('child reply\n', 'utf8'));
  assert.deepEqual(fs.readdirSync(parent), ['child']);
});

test('adopting a child clears reply proof for the current worker run', (t) => {
  const parent = makeRunDir(t);
  const child = makeRunDir(t);
  setWorkerDir(parent);
  assert.deepEqual(emitReply('parent reply'), { outcome: 'published' });
  assert.equal(replyProvenFor(parent), true);
  assert.equal(replyProvenFor(child), false);

  adoptRun(child, 'codex-scout');

  assert.equal(replyProvenFor(child), false);
  assert.equal(replyProvenFor(parent), false);
  assert.deepEqual(emitReply('child reply'), { outcome: 'published' });
  assert.equal(replyProvenFor(child), true);
});

test('launcher prints the reply once without publishing a file', (t) => {
  const dir = makeRunDir(t);
  setRun(dir, 'codex-scout');
  const printed = t.mock.method(console, 'log', () => {});

  assert.deepEqual(emitReply('launcher reply'), { outcome: 'console' });
  assert.equal(replyProvenFor(dir), false);
  assert.deepEqual(printed.mock.calls.map(({ arguments: args }) => args), [['launcher reply']]);
  assert.deepEqual(fs.readdirSync(dir), []);
});
