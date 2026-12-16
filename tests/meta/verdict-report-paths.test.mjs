import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { encodeSnapshot } from '../../src/home/lib/meta/snapshot-format.mjs';
import { resolveStatus } from '../../src/home/lib/meta/verdict.mjs';
import { buildResult, makeChainRoot, makeRun } from './test-fixtures.mjs';

const snapshot = (...files) => encodeSnapshot(files.map((file) => ({ path: file, state: '1\t2' })));
const empty = snapshot();
const ok = { status: 'OK', reason: null, rule: null };
const report = (...files) => buildResult(files.map((file) => ({ file })));
const resolve = (runDir, result) => resolveStatus({
  resultOk: true, exit: 0, agent: 'codex-build', result, runDir,
});

function judge(result, before, after) {
  return resolve(makeRun({ before, after, result }), result);
}

for (const file of [
  'pkg/fight/CombatSys 3.0/x.inc',
  'src/a&b.mjs',
  'src/comma, file.mjs',
  'src/semicolon; file.mjs',
  'src/{left,right}.mjs',
  'src/[id]/index.mjs',
  'src/literal*.mjs',
  'src/путь.mjs',
  'src/trailing space.mjs ',
  ',',
  ' ',
]) {
  // The paths live in snapshot text, so the literal asterisk works on Windows too.
  test(`a build can report ${JSON.stringify(file)} by its literal name`, () => {
    assert.deepEqual(judge(report(file), empty, snapshot(file)), ok);
  });
}

test('one literal match is enough when the matching file was deleted', () => {
  const file = 'src/deleted; file.mjs';
  assert.deepEqual(judge(report('src/other.mjs', file), snapshot(file), empty), ok);
});

function judgeCarried(file) {
  const after = snapshot(file);
  const result = report(file);
  const root = makeChainRoot([
    { name: 'first', at: '2026-12-14T10:00:00Z', before: empty, after, result },
    { name: 'second', at: '2026-12-14T11:00:00Z', before: after, after, result },
  ]);
  return resolve(path.join(root, 'second'), result);
}

test('a literal path changed in an earlier pass establishes carried agreement', () => {
  assert.deepEqual(judgeCarried('src/путь/{left,right}; file.mjs'), { ...ok, carried: true });
});

test('a service-directory report is refused before a matching earlier pass can excuse it', () => {
  const verdict = judgeCarried('.codex/comma, file.mjs');
  assert.equal(verdict.status, 'FAIL');
  assert.match(verdict.reason, /report describes work in service directories/);
});

for (const [file, declared] of [
  ['src/real.mjs', 'src/other.mjs'],
  ['src/with, tail.mjs', 'tail.mjs'],
  ['src/with, tail.mjs', 'src/other, tail.mjs'],
  ['src/with space.mjs', 'space.mjs'],
  ['src/with space.mjs', 'src/other space.mjs'],
]) {
  test(`reporting ${declared} fails when only ${file} changed`, () => {
    const verdict = judge(report(declared), empty, snapshot(file));
    assert.equal(verdict.status, 'FAIL');
    assert.match(verdict.reason, /report names .* but .* changed/);
  });
}

for (const [declared, file] of [
  ['src/cost/{types,reader}.ts', 'src/cost/reader.ts'],
  ['a/x.test.ts; b/y.test.ts', 'b/y.test.ts'],
  [path.resolve('src/with space.mjs'), 'src/with space.mjs'],
]) {
  test(`falling back from ${declared} matches ${file}`, () => {
    assert.deepEqual(judge(report(declared), empty, snapshot(file)), ok);
  });
}

test('an empty report succeeds with an empty delta and fails with a changed file', () => {
  assert.deepEqual(judge(report(), empty, empty), ok);
  const verdict = judge(report(), empty, snapshot('src/with space.mjs'));
  assert.equal(verdict.status, 'FAIL');
  assert.match(verdict.reason, /the report names no changes/);
});
