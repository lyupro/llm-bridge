/** Guards OW-098 D18 run ID classification and legacy ID derivation. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readRecordFact } from '../../src/home/lib/meta/record-fact.mjs';
import {
  canonicalProjectName, LEGACY_RUN_ID_PREFIX, readRunAttemptId, RUN_ID_READER_REASON, RUN_ID_SOURCE,
} from '../../src/home/lib/meta/run-attempt-id.mjs';
import { RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const markedName = '2026-01-01_000000.rid1_slug';
const legacyName = '2026-01-01_000000_slug';
const recordedId = '12345678-9abc-4def-8abc-123456789abc';
const validRecord = { version: 1, runId: recordedId };
const recorded = { runId: recordedId, source: 'recorded', reason: null };
const legacy = {
  runId: 'legacy-v1-a44625f858089d23f5bad1b0e92610c3847faeb6e7710fa0dd9dc20f81ccb698',
  source: 'legacy', reason: null,
};

function makeRun(runName, projectName = 'project', root = makeTempTree('run-attempt-id-')) {
  const runDir = path.join(root, projectName, runName);
  fs.mkdirSync(runDir, { recursive: true });
  return runDir;
}

function failure(reason) {
  return { runId: null, source: null, reason };
}

test('reader constants are frozen and stable', () => {
  assert.deepEqual(RUN_ID_READER_REASON, {
    MISSING: 'missing', UNREADABLE: 'unreadable', INVALID: 'invalid',
    UNSUPPORTED_VERSION: 'unsupported_version', INCONSISTENT_REGISTRATION: 'inconsistent_registration',
  });
  assert.deepEqual(RUN_ID_SOURCE, { RECORDED: 'recorded', LEGACY: 'legacy' });
  assert.equal(LEGACY_RUN_ID_PREFIX, 'legacy-v1-');
  assert.ok(Object.isFrozen(RUN_ID_READER_REASON));
  assert.ok(Object.isFrozen(RUN_ID_SOURCE));
});

for (const [label, runName, contents, expected] of [
  ['marked with valid v1', markedName, JSON.stringify(validRecord), recorded],
  ['marked with a collision suffix', `${markedName}-2`, JSON.stringify(validRecord), recorded],
  ['marked without a record', markedName, null, failure('missing')],
  ['marked with non-JSON text', markedName, '{', failure('invalid')],
  ['marked with an array', markedName, '[]', failure('invalid')],
  ['marked with null', markedName, 'null', failure('invalid')],
  ['marked with a primitive', markedName, '"id"', failure('invalid')],
  ['marked with v2', markedName, '{"version":2}', failure('unsupported_version')],
  ['marked without a version', markedName, '{}', failure('unsupported_version')],
  ['marked with a string version', markedName, '{"version":"1"}', failure('unsupported_version')],
  ['marked with an extra key', markedName, JSON.stringify({ ...validRecord, extra: true }), failure('invalid')],
  ['marked with a substituted key', markedName, JSON.stringify({ version: 1, extra: recordedId }), failure('invalid')],
  ['marked without an ID', markedName, '{"version":1}', failure('invalid')],
  ['marked with uppercase UUID', markedName, JSON.stringify({ ...validRecord, runId: recordedId.toUpperCase() }), failure('invalid')],
  ['unmarked without a record', legacyName, null, legacy],
  ['unmarked with a valid record', legacyName, JSON.stringify(validRecord), failure('inconsistent_registration')],
  ['unmarked with a broken record', legacyName, '{', failure('inconsistent_registration')],
]) {
  test(label, (t) => {
    const runDir = makeRun(runName);
    if (contents !== null) fs.writeFileSync(path.join(runDir, RUN_ID_FILE), contents, 'utf8');
    const result = readRunAttemptId({ runDir });
    assert.deepEqual(result, expected);
    assert.ok(Object.isFrozen(result));

    const list = t.mock.method(fs, 'readdirSync');
    const withNames = readRunAttemptId({ runDir, names: { projectName: 'project', runName } });
    assert.deepEqual(withNames, result);
    assert.ok(Object.isFrozen(withNames));
    assert.equal(list.mock.callCount(), 0);
  });
}

for (const [runName, reason] of [[markedName, 'unreadable'], [legacyName, 'inconsistent_registration']]) {
  test(`${runName} with a directory in place of its record returns ${reason}`, () => {
    const runDir = makeRun(runName);
    const record = path.join(runDir, RUN_ID_FILE);
    fs.mkdirSync(record);
    assert.deepEqual(readRecordFact(record), { kind: 'unreadable' });
    const result = readRunAttemptId({ runDir });
    assert.deepEqual(result, failure(reason));
    assert.ok(Object.isFrozen(result));
  });
}

test('a marked record entry with an absent target is unreadable', (t) => {
  const runDir = makeRun(markedName);
  const record = path.join(runDir, RUN_ID_FILE);
  fs.writeFileSync(record, JSON.stringify(validRecord), 'utf8');
  const readFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === record) throw Object.assign(new Error('Target is absent'), { code: 'ENOENT' });
    return readFileSync(file, ...args);
  });
  assert.deepEqual(readRecordFact(record), { kind: 'absent' });
  assert.deepEqual(readRunAttemptId({ runDir }), failure('unreadable'));
});

test('missing and non-directory run paths throw lookup errors', () => {
  const runDir = path.join(makeTempTree('run-attempt-id-'), 'run');
  const names = { projectName: path.basename(path.dirname(runDir)), runName: 'run' };
  assert.throws(() => readRunAttemptId({ runDir }), { code: 'ENOENT' });
  assert.throws(() => readRunAttemptId({ runDir, names }), { code: 'ENOENT' });
  fs.writeFileSync(runDir, '', 'utf8');
  assert.throws(() => readRunAttemptId({ runDir }), /not a directory/);
  assert.throws(() => readRunAttemptId({ runDir, names }), /not a directory/);
});

test('resolves the canonical project name using D18 matching', (t) => {
  const storeDir = makeTempTree('run-attempt-id-');
  const projectDir = path.join(storeDir, 'project');
  let entries = ['PROJECT', 'project', 'Project'];
  const readDir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, ...args) => dir === storeDir ? entries : readDir(dir, ...args));

  assert.equal(canonicalProjectName(projectDir), 'project');
  entries = ['PROJECT'];
  assert.equal(canonicalProjectName(projectDir), 'PROJECT');
  entries = ['PROJECT', 'Project'];
  assert.throws(() => canonicalProjectName(projectDir), {
    message: `Expected one directory entry for ${projectDir}, found 2`,
  });
  entries = ['other'];
  assert.throws(() => canonicalProjectName(projectDir), {
    message: `Expected one directory entry for ${projectDir}, found 0`,
  });
});

for (const [label, entries, count] of [
  ['an exact match among folded matches', [legacyName.toUpperCase(), legacyName], null],
  ['no match', ['other'], 0],
  ['multiple folded matches', [legacyName.toUpperCase(), '2026-01-01_000000_Slug'], 2],
]) {
  test(`on-disk lookup handles ${label}`, (t) => {
    const runDir = makeRun(legacyName);
    const projectDir = path.dirname(runDir);
    const readdirSync = fs.readdirSync;
    t.mock.method(fs, 'readdirSync', (dir, ...args) => dir === projectDir ? entries : readdirSync(dir, ...args));
    if (count === null) assert.deepEqual(readRunAttemptId({ runDir }), legacy);
    else assert.throws(() => readRunAttemptId({ runDir }), new RegExp(`found ${count}$`));
  });
}

test('legacy IDs include the collision suffix', () => {
  const runDir = makeRun(legacyName);
  const collisionDir = `${runDir}-2`;
  fs.mkdirSync(collisionDir);
  const collision = readRunAttemptId({ runDir: collisionDir });
  assert.equal(collision.source, 'legacy');
  assert.match(collision.runId, /^legacy-v1-[0-9a-f]{64}$/);
  assert.notEqual(collision.runId, readRunAttemptId({ runDir }).runId);
});

test('the reader ignores status.json', (t) => {
  const runDir = makeRun(legacyName);
  const statusFile = path.join(runDir, 'status.json');
  fs.writeFileSync(statusFile, JSON.stringify({ runId: recordedId }), 'utf8');
  const reads = t.mock.method(fs, 'readFileSync');
  assert.deepEqual(readRunAttemptId({ runDir }), legacy);
  assert.ok(reads.mock.calls.every(({ arguments: [file] }) => file !== statusFile));
});

test('Windows paths with different casing use the on-disk project and run names', { skip: process.platform !== 'win32' }, () => {
  const root = makeTempTree('run-attempt-id-');
  makeRun('2026-01-01_000000_Slug', 'Project', root);
  const runDir = path.join(root, 'PROJECT', legacyName.toUpperCase());
  assert.deepEqual(readRunAttemptId({ runDir }), {
    runId: 'legacy-v1-56f0d8327a44876f571342a381d90fbb0b47acb9f639a2bf43876786a4a0b7ed',
    source: 'legacy', reason: null,
  });
});
