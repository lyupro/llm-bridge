/** Records the runner's failure and reply publication phase as a separate diagnostic under OW-098 D21. */
import fs from 'node:fs';
import path from 'node:path';
import { copyFields, parseRecordJsonBytes, requireField, requireKeys } from './run-settlement.mjs';

export const RUNNER_CRASH_NOTE_FILE = 'runner-crash.json';
export const RUNNER_CRASH_NOTE_VERSION = 1;
export const RUNNER_CRASH_PHASE = Object.freeze({
  AFTER_REPLY: 'after_reply',
  BEFORE_REPLY: 'before_reply',
  REPLY_NOT_PUBLISHED: 'reply_not_published',
});

const NOTE_KEYS = ['version', 'phase', 'error', 'log'];
const PHASE_MESSAGES = Object.freeze({
  [RUNNER_CRASH_PHASE.AFTER_REPLY]: 'Runner crashed after answering',
  [RUNNER_CRASH_PHASE.BEFORE_REPLY]: 'Runner crashed before publishing its reply; the reply is the recorded close text',
  [RUNNER_CRASH_PHASE.REPLY_NOT_PUBLISHED]: 'Runner crashed and could not publish its reply',
});

export function validateRunnerCrashNoteV1(value) {
  requireKeys(value, NOTE_KEYS, 'runnerCrashNote');
  requireField(value.version === RUNNER_CRASH_NOTE_VERSION, 'version', 'must be 1');
  requireField(Object.values(RUNNER_CRASH_PHASE).includes(value.phase), 'phase', 'must be a runner crash phase');
  requireField(typeof value.error === 'string' && value.error.length <= 150 && !/[\r\n\u2028\u2029]/.test(value.error),
    'error', 'must be a single-line string of at most 150 characters');
  requireField(value.log === 'stderr.log', 'log', 'must be stderr.log');
  return true;
}

export function buildRunnerCrashNoteV1(facts) {
  validateRunnerCrashNoteV1(facts);
  return Object.freeze(copyFields(facts, NOTE_KEYS));
}

export function runnerCrashNoteBytes(note) {
  return Buffer.from(`${JSON.stringify(buildRunnerCrashNoteV1(note), null, 2)}\n`, 'utf8');
}

export function parseRunnerCrashNoteBytes(buffer) {
  return buildRunnerCrashNoteV1(parseRecordJsonBytes(buffer, RUNNER_CRASH_NOTE_FILE, 'Runner crash note'));
}

export function readRunnerCrashNote(runDir) {
  const file = path.join(runDir, RUNNER_CRASH_NOTE_FILE);
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return Object.freeze({ kind: 'absent' });
    return Object.freeze({ kind: 'unreadable' });
  }

  try {
    return Object.freeze({ kind: 'present', value: parseRunnerCrashNoteBytes(bytes) });
  } catch {
    return Object.freeze({ kind: 'invalid' });
  }
}

export function runnerCrashNoteLines(runDir) {
  const note = readRunnerCrashNote(runDir);
  if (note.kind === 'absent') return [];
  if (note.kind !== 'present') {
    return [`Runner crash note is ${note.kind}: ${path.join(runDir, RUNNER_CRASH_NOTE_FILE)}`];
  }

  const { phase, error, log } = note.value;
  return [`${PHASE_MESSAGES[phase]}: ${error} · stack in ${path.join(runDir, log)}`];
}
