/** Guards OW-098 7.4i recursive purge footprint inspection. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { inspectPurgeFootprint } from '../../cli/runs-inventory.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const unmarked = () => ({ protected: false, reason: 'legacy' });
const unreceipted = () => ({ protected: true, reason: 'unreceipted' });
const clear = { complete: true, protected: [], unreadable: [] };

test('inspects an unmarked tree and calls protection only on directories', () => {
  const target = makeTempTree('purge-footprint-');
  const run = path.join(target, 'run');
  fs.mkdirSync(run);
  const file = path.join(run, 'log');
  fs.writeFileSync(file, 'log', 'utf8');
  const decided = [];

  const protection = (dir) => {
    decided.push(dir);
    return unmarked();
  };
  assert.deepEqual(inspectPurgeFootprint(target, protection), clear);
  assert.deepEqual(inspectPurgeFootprint(file, protection), clear);
  assert.deepEqual(decided.sort(), [target, run]);
});

test('reports protection on the target run itself', () => {
  const target = makeTempTree('purge-footprint-run-');

  assert.deepEqual(inspectPurgeFootprint(target, unreceipted), {
    ...clear,
    protected: [{ path: target, reason: 'unreceipted' }],
  });
});

test('collects an attempt two levels below a project even under a protected directory', () => {
  const target = makeTempTree('purge-footprint-project-');
  const folder = path.join(target, 'run');
  const attempt = path.join(folder, 'attempt');
  fs.mkdirSync(attempt, { recursive: true });

  const result = inspectPurgeFootprint(target, (dir) => {
    if (dir === folder) return { protected: true, reason: 'receipt-invalid' };
    return dir === attempt ? unreceipted() : unmarked();
  });
  assert.deepEqual(result, {
    ...clear,
    protected: [
      { path: folder, reason: 'receipt-invalid' },
      { path: attempt, reason: 'unreceipted' },
    ],
  });
});

test('records read errors and still inspects other subtrees in a stable order', () => {
  const target = makeTempTree('purge-footprint-read-');
  const names = ['a-blocked', 'b-run', 'y-run', 'z-blocked'];
  for (const name of names) fs.mkdirSync(path.join(target, name));
  const [firstBlocked, firstRun, lastRun, lastBlocked] = names.map((name) => path.join(target, name));
  const filesystem = {
    lstatSync: fs.lstatSync,
    readdirSync(dir) {
      if (dir === target) return names;
      if (dir === firstBlocked || dir === lastBlocked) {
        throw Object.assign(new Error('Read denied'), { code: 'EACCES' });
      }
      return fs.readdirSync(dir);
    },
  };

  const result = inspectPurgeFootprint(target,
    (dir) => dir === target ? unmarked() : unreceipted(), { fs: filesystem });
  assert.deepEqual(result, {
    complete: false,
    protected: [
      { path: firstBlocked, reason: 'unreceipted' },
      { path: firstRun, reason: 'unreceipted' },
      { path: lastRun, reason: 'unreceipted' },
      { path: lastBlocked, reason: 'unreceipted' },
    ],
    unreadable: [firstBlocked, lastBlocked],
  });
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.protected));
  assert.ok(result.protected.every(Object.isFrozen));
  assert.ok(Object.isFrozen(result.unreadable));
});

test('accepts an absent target but records a missing child and an inaccessible target', () => {
  const target = makeTempTree('purge-footprint-stat-');
  const missing = path.join(target, 'missing');
  const decided = [];
  const protection = (dir) => {
    decided.push(dir);
    return unmarked();
  };
  assert.deepEqual(inspectPurgeFootprint(missing, protection), clear);

  const listedChild = { lstatSync: fs.lstatSync, readdirSync: () => ['missing'] };
  assert.deepEqual(inspectPurgeFootprint(target, protection, { fs: listedChild }), {
    ...clear, complete: false, unreadable: [missing],
  });

  const inaccessible = {
    lstatSync() {
      throw Object.assign(new Error('Stat denied'), { code: 'EACCES' });
    },
  };
  assert.deepEqual(inspectPurgeFootprint(target, protection, { fs: inaccessible }), {
    ...clear, complete: false, unreadable: [target],
  });
  assert.deepEqual(decided, [target]);
});

test('treats a link to a protected outside directory as a leaf at either level', (t) => {
  const target = makeTempTree('purge-footprint-link-');
  const outside = makeTempTree('purge-footprint-outside-');
  fs.mkdirSync(path.join(outside, 'attempt'));
  const link = path.join(target, 'outside-link');
  try {
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (!['EACCES', 'EPERM', 'ENOSYS', 'ENOTSUP'].includes(error.code)) throw error;
    t.skip(`This host cannot create a directory link (${error.code})`);
    return;
  }

  const reads = [];
  const decided = [];
  const filesystem = {
    lstatSync: fs.lstatSync,
    readdirSync(dir) {
      reads.push(dir);
      return fs.readdirSync(dir);
    },
  };
  const protection = (dir) => {
    decided.push(dir);
    return dir === target ? unmarked() : unreceipted();
  };
  assert.deepEqual(inspectPurgeFootprint(target, protection, { fs: filesystem }), clear);
  assert.deepEqual(inspectPurgeFootprint(link, protection, { fs: filesystem }), clear);
  assert.deepEqual(inspectPurgeFootprint(link + path.sep, protection, { fs: filesystem }), clear);
  assert.deepEqual(reads, [target]);
  assert.deepEqual(decided, [target]);
});

test('a throwing decision protects its directory and leaves descendants inspectable', () => {
  const target = makeTempTree('purge-footprint-decision-');
  const run = path.join(target, 'run');
  fs.mkdirSync(run);

  const result = inspectPurgeFootprint(target, (dir) => {
    if (dir === target) throw new Error('Decision failed');
    return unreceipted();
  });
  assert.deepEqual(result, {
    ...clear,
    protected: [
      { path: target, reason: 'uninspectable' },
      { path: run, reason: 'unreceipted' },
    ],
  });
});

test('requires a protection function even when the target is absent', () => {
  const tree = makeTempTree('purge-footprint-argument-');
  const missing = path.join(tree, 'missing');

  assert.throws(() => inspectPurgeFootprint(missing), TypeError);
  assert.throws(() => inspectPurgeFootprint(missing, {}), TypeError);
});
