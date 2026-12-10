/** Builds and publishes the stdin send evidence for one attempt (OW-098 D29/D30). */
import fs from 'node:fs';
import path from 'node:path';
import { readRecordFact } from '../meta/record-fact.mjs';
import { isNullableSha256, parseRecordJsonBytes } from '../meta/run-settlement.mjs';
import { PUBLISH_CONFLICT, publishRunBytesOnce } from '../publish-once.mjs';
import { noteEvidencePublicationConflict } from './evidence-conflict.mjs';
import { isRunId, RUN_ID_FILE, RUN_ID_VERSION } from './run-id.mjs';

export const SEND_EVIDENCE_FILE = 'send-evidence.json';
const KEYS = [
  'version', 'runId', 'outcome', 'stdinSha256', 'stdinBytes', 'taskBodySha256',
  'bodyIncludedAndWriteCompleted', 'error',
];

function isValidRecord(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return false;
  const keys = Object.keys(record);
  if (keys.length !== KEYS.length || !KEYS.every((key, index) => keys[index] === key)) return false;
  const { version, runId, outcome, stdinSha256, stdinBytes, taskBodySha256,
    bodyIncludedAndWriteCompleted, error } = record;
  if (version !== 1 || !isRunId(runId) || !isNullableSha256(taskBodySha256)) return false;

  if (outcome === 'completed') {
    return stdinSha256 !== null && isNullableSha256(stdinSha256) &&
      Number.isSafeInteger(stdinBytes) && stdinBytes >= 0 &&
      bodyIncludedAndWriteCompleted === (taskBodySha256 === null ? null : true) && error === null;
  }
  return stdinSha256 === null && stdinBytes === null && bodyIncludedAndWriteCompleted === null &&
    ((outcome === 'failed' && typeof error === 'string') || (outcome === 'unknown' && error === null));
}

export function readSendEvidence(runDir) {
  const file = path.join(runDir, SEND_EVIDENCE_FILE);
  let bytes;
  try {
    const entry = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!entry) return { kind: 'absent' };
    if (!entry.isFile()) return { kind: 'invalid', reason: 'unreadable' };
    bytes = fs.readFileSync(file);
  } catch {
    return { kind: 'invalid', reason: 'unreadable' };
  }
  try {
    const record = parseRecordJsonBytes(bytes, SEND_EVIDENCE_FILE, 'Send evidence');
    return isValidRecord(record) ? { kind: 'present', record } : { kind: 'invalid', reason: 'shape' };
  } catch {
    return { kind: 'invalid', reason: 'json' };
  }
}

function note(runDir, message) {
  try {
    fs.appendFileSync(path.join(runDir, 'stderr.log'), `\nrun-codex: ${SEND_EVIDENCE_FILE}: ${message}\n`, 'utf8');
  } catch {
    // D29 makes the evidence independent of the verdict, even if its diagnostic cannot be saved.
  }
}

export function publishSendEvidence({ runDir, send, taskBodySha256 }) {
  const { value: id } = readRecordFact(path.join(runDir, RUN_ID_FILE));
  if (id?.version !== RUN_ID_VERSION || !isRunId(id.runId) || Object.keys(id).length !== 2) {
    note(runDir, `skipped because ${RUN_ID_FILE} has no valid run ID`);
    return { outcome: 'skipped' };
  }

  const completed = send.status === 'completed';
  const record = {
    version: 1,
    runId: id.runId,
    outcome: send.status,
    stdinSha256: completed ? send.stdinSha256 : null,
    stdinBytes: completed ? send.bytes : null,
    taskBodySha256,
    bodyIncludedAndWriteCompleted: completed && taskBodySha256 !== null ? true : null,
    error: send.status === 'failed' ? send.error : null,
  };
  let bytes;
  try {
    bytes = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
    return publishRunBytesOnce(path.join(runDir, SEND_EVIDENCE_FILE), bytes);
  } catch (error) {
    if (error.code === PUBLISH_CONFLICT) {
      noteEvidencePublicationConflict({ runDir, file: SEND_EVIDENCE_FILE, rejectedBytes: bytes, error });
      return { outcome: 'conflict' };
    }
    note(runDir, error.message);
    return { outcome: 'failed' };
  }
}
