/** Guards OW-098 D18 run folder naming and write-once attempt IDs. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  isMarkedRunDirName, isRunId, markRunDirPath, newRunId, publishRunId,
  RUN_FOLDER_MARKER, RUN_ID_FILE, RUN_ID_VERSION,
} from '../../src/home/lib/runner/run-id.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const RUN_ID = '12345678-abcd-4123-8123-123456abcdef';
const STAMP = '2026-12-02_175331';

function fixture(t) {
  const dir = makeTempTree('run-id-');
  t.after(() => removeTempTree(dir));
  return dir;
}

test('exports the D18 artifact and folder constants', () => {
  assert.equal(RUN_ID_FILE, 'run-id.json');
  assert.equal(RUN_ID_VERSION, 1);
  assert.equal(RUN_FOLDER_MARKER, '.rid1_');
});

test('newRunId creates distinct UUIDv4 strings', () => {
  const first = newRunId();
  const second = newRunId();
  assert.equal(isRunId(first), true);
  assert.equal(isRunId(second), true);
  assert.notEqual(first, second);
});

test('isRunId accepts only canonical lowercase UUIDv4 strings with the RFC variant', () => {
  for (const variant of ['8', '9', 'a', 'b']) {
    assert.equal(isRunId(`12345678-abcd-4123-${variant}123-123456abcdef`), true);
  }
  for (const value of [
    RUN_ID.toUpperCase(), `{${RUN_ID}}`, '12345678-abcd-1123-8123-123456abcdef',
    '12345678-abcd-4123-c123-123456abcdef', `legacy-v1-${RUN_ID}`, `${RUN_ID}\n`,
    undefined, null, 123, [RUN_ID], { runId: RUN_ID },
  ]) {
    assert.equal(isRunId(value), false);
  }
});

test('markRunDirPath inserts the marker before the slug and preserves the parent spelling', () => {
  const parent = ['.', `parent_${STAMP}`, '..', 'runs'].join(path.sep);
  for (const slug of ['slug', 'slug_with.parts', 'slug-2']) {
    assert.equal(
      markRunDirPath(`${parent}${path.sep}${STAMP}_${slug}`),
      `${parent}${path.sep}${STAMP}.rid1_${slug}`,
    );
  }
  assert.equal(markRunDirPath(`${STAMP}_slug`), `${STAMP}.rid1_slug`);
  assert.throws(() => markRunDirPath(path.join(STAMP, 'slug')), { name: 'Error' });
  assert.throws(() => markRunDirPath(`${STAMP}-slug`), { name: 'Error' });
});

test('isMarkedRunDirName requires the marker immediately after the timestamp and a slug', () => {
  assert.equal(isMarkedRunDirName(`${STAMP}.rid1_slug_with.parts-2`), true);
  for (const name of [
    `${STAMP}_slug`, `${STAMP}_slug.rid1_tail`, `prefix_${STAMP}.rid1_slug`,
    `${STAMP}.rid1_`, `${STAMP}Xrid1_slug`, '.rid1_slug', '', null, 123, [`${STAMP}.rid1_slug`],
  ]) {
    assert.equal(isMarkedRunDirName(name), false);
  }
});

test('publishRunId writes exactly the D18 record and preserves its bytes on a second publication', (t) => {
  const dir = fixture(t);
  const file = path.join(dir, 'run-id.json');
  publishRunId(dir, RUN_ID);
  const first = fs.readFileSync(file);
  assert.deepEqual(JSON.parse(first.toString('utf8')), { version: 1, runId: RUN_ID });

  assert.throws(() => publishRunId(dir, '12345678-abcd-4123-8123-123456abcdee'), /already exists/);
  assert.deepEqual(fs.readFileSync(file), first);
});

test('publishRunId refuses an invalid ID without writing any files', (t) => {
  const dir = fixture(t);
  assert.throws(() => publishRunId(dir, RUN_ID.toUpperCase()), /Invalid run ID/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('publishRunId propagates ENOENT for a missing run directory', (t) => {
  const dir = fixture(t);
  assert.throws(() => publishRunId(path.join(dir, 'missing'), RUN_ID), { code: 'ENOENT' });
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('publishRunId propagates the atomic writer error without leaving an artifact', (t) => {
  const dir = fixture(t);
  const failure = Object.assign(new Error('rename failed'), { code: 'EIO' });
  t.mock.method(fs, 'renameSync', () => { throw failure; });
  assert.throws(() => publishRunId(dir, RUN_ID), (error) => error === failure);
  assert.deepEqual(fs.readdirSync(dir), []);
});
