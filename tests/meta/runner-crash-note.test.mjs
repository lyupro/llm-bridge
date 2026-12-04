/** Guards OW-098 D21 crash note validation, canonical bytes, and read outcomes. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildRunnerCrashNoteV1, parseRunnerCrashNoteBytes, readRunnerCrashNote, RUNNER_CRASH_NOTE_FILE,
  RUNNER_CRASH_NOTE_VERSION, RUNNER_CRASH_PHASE, runnerCrashNoteBytes, runnerCrashNoteLines,
  validateRunnerCrashNoteV1,
} from '../../src/home/lib/meta/runner-crash-note.mjs';
import { withTempTree } from '../temp-tree.mjs';

const facts = { log: 'stderr.log', error: 'Échec', phase: 'after_reply', version: 1 };
const expectedBytes = Buffer.from(`{
  "version": 1,
  "phase": "after_reply",
  "error": "Échec",
  "log": "stderr.log"
}
`, 'utf8');

test('builds and parses frozen crash notes in v1 key order with stable bytes', () => {
  const record = buildRunnerCrashNoteV1(facts);
  const parsed = parseRunnerCrashNoteBytes(Buffer.from(JSON.stringify(facts), 'utf8'));

  assert.equal(RUNNER_CRASH_NOTE_FILE, 'runner-crash.json');
  assert.equal(RUNNER_CRASH_NOTE_VERSION, 1);
  assert.deepEqual(RUNNER_CRASH_PHASE, {
    AFTER_REPLY: 'after_reply', BEFORE_REPLY: 'before_reply', REPLY_NOT_PUBLISHED: 'reply_not_published',
  });
  assert.ok(Object.isFrozen(RUNNER_CRASH_PHASE));
  assert.equal(validateRunnerCrashNoteV1(record), true);
  assert.deepEqual(parseRunnerCrashNoteBytes(expectedBytes), record);
  assert.deepEqual(runnerCrashNoteBytes(facts), expectedBytes);
  for (const value of [record, parsed]) {
    assert.deepEqual(value, facts);
    assert.deepEqual(Object.keys(value), ['version', 'phase', 'error', 'log']);
    assert.ok(Object.isFrozen(value));
    assert.deepEqual(runnerCrashNoteBytes(value), expectedBytes);
  }
});

test('round-trips the reply_not_published phase with a 150-character error', () => {
  const note = { ...facts, phase: RUNNER_CRASH_PHASE.REPLY_NOT_PUBLISHED, error: 'x'.repeat(150) };
  assert.deepEqual(parseRunnerCrashNoteBytes(runnerCrashNoteBytes(note)), note);
});

test('round-trips and renders the before_reply phase', () => withTempTree('runner-crash-note-', (dir) => {
  const note = { ...facts, phase: RUNNER_CRASH_PHASE.BEFORE_REPLY };
  const bytes = runnerCrashNoteBytes(note);
  assert.deepEqual(parseRunnerCrashNoteBytes(bytes), note);
  fs.writeFileSync(path.join(dir, RUNNER_CRASH_NOTE_FILE), bytes);
  assert.deepEqual(runnerCrashNoteLines(dir), [
    'Runner crashed before publishing its reply; the reply is the recorded close text: '
      + `Échec · stack in ${path.join(dir, 'stderr.log')}`,
  ]);
}));

for (const [label, fields, error] of [
  ['wrong version', { version: 2 }, /version/],
  ['unknown phase', { phase: 'unknown_phase' }, /phase/],
  ['non-string error', { error: null }, /error/],
  ['an LF in the error', { error: 'line\nbreak' }, /error/],
  ['a CR in the error', { error: 'line\rbreak' }, /error/],
  ['a Unicode line separator in the error', { error: 'line\u2028break' }, /error/],
  ['a 151-character error', { error: 'x'.repeat(151) }, /error/],
  ['another log value', { log: 'stdout.log' }, /log/],
  ['an extra key', { extra: null }, /extra/],
]) {
  test(`rejects ${label}`, () => {
    const invalid = { ...facts, ...fields };
    assert.throws(() => validateRunnerCrashNoteV1(invalid), error);
    assert.throws(() => buildRunnerCrashNoteV1(invalid), error);
    assert.throws(() => parseRunnerCrashNoteBytes(Buffer.from(JSON.stringify(invalid), 'utf8')), error);
  });
}

test('rejects every missing v1 key', () => {
  for (const key of Object.keys(facts)) {
    const incomplete = { ...facts };
    delete incomplete[key];
    assert.throws(() => buildRunnerCrashNoteV1(incomplete), new RegExp(`${key} is required`));
  }
});

test('reading a missing note reports absent and creates nothing', () => withTempTree('runner-crash-note-', (dir) => {
  const result = readRunnerCrashNote(dir);
  assert.deepEqual(result, { kind: 'absent' });
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(fs.readdirSync(dir), []);
}));

test('reading a directory at the note path reports unreadable', () => withTempTree('runner-crash-note-', (dir) => {
  fs.mkdirSync(path.join(dir, RUNNER_CRASH_NOTE_FILE));
  const result = readRunnerCrashNote(dir);
  assert.deepEqual(result, { kind: 'unreadable' });
  assert.ok(Object.isFrozen(result));
}));

test('reading broken JSON reports invalid and preserves its bytes', () => withTempTree('runner-crash-note-', (dir) => {
  const file = path.join(dir, RUNNER_CRASH_NOTE_FILE);
  fs.writeFileSync(file, '{', 'utf8');
  const result = readRunnerCrashNote(dir);
  assert.deepEqual(result, { kind: 'invalid' });
  assert.ok(Object.isFrozen(result));
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
}));

test('reading a valid note returns the frozen record and preserves its bytes', () => withTempTree('runner-crash-note-', (dir) => {
  const file = path.join(dir, RUNNER_CRASH_NOTE_FILE);
  fs.writeFileSync(file, expectedBytes);
  const result = readRunnerCrashNote(dir);
  assert.deepEqual(result, { kind: 'present', value: facts });
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.value));
  assert.deepEqual(fs.readFileSync(file), expectedBytes);
}));
