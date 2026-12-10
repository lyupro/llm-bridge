/** Persists OW-098 D33 publication disputes even when the winning witness still parses. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readRecordFact } from '../meta/record-fact.mjs';
import { isNullableSha256, parseRecordJsonBytes } from '../meta/run-settlement.mjs';
import { PUBLISH_CONFLICT, publishRunBytesOnce } from '../publish-once.mjs';
import { isRunId, RUN_ID_FILE, RUN_ID_VERSION } from './run-id.mjs';

function conflictPath(runDir, file) {
  if (typeof file !== 'string' || !file || file === '.' || file === '..' || /[\\/:\0]/.test(file)) {
    throw new TypeError('Evidence conflict requires an attempt-relative file name');
  }
  return path.join(runDir, `${file}.conflict.json`);
}

function conflictBytes({ runId, file, existingSha256, rejectedSha256 }) {
  const record = { version: 1, runId, file, existingSha256, rejectedSha256 };
  return Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
}

function hasConflictFields(record) {
  return (record.runId === null || isRunId(record.runId)) &&
    typeof record.existingSha256 === 'string' && isNullableSha256(record.existingSha256) &&
    typeof record.rejectedSha256 === 'string' && isNullableSha256(record.rejectedSha256);
}

export function recordEvidenceConflict({ runDir, file, runId, existingSha256, rejectedSha256 }) {
  const record = { runId, file, existingSha256, rejectedSha256 };
  const destination = conflictPath(runDir, file);
  if (!hasConflictFields(record)) throw new TypeError('Invalid evidence conflict fields');
  try {
    return publishRunBytesOnce(destination, conflictBytes(record));
  } catch (error) {
    // D33 preserves the first dispute. An existing malformed entry also rejects the witness.
    if (error.code === PUBLISH_CONFLICT) return { outcome: 'existing', directoryFlushed: false };
    throw error;
  }
}

export function readEvidenceConflict({ runDir, file }) {
  const destination = conflictPath(runDir, file);
  let bytes;
  try {
    const entry = fs.lstatSync(destination, { throwIfNoEntry: false });
    if (!entry) return { kind: 'absent' };
    if (!entry.isFile()) return { kind: 'invalid', reason: 'unreadable' };
    bytes = fs.readFileSync(destination);
  } catch {
    return { kind: 'invalid', reason: 'unreadable' };
  }
  try {
    const record = parseRecordJsonBytes(bytes, path.basename(destination), 'Evidence conflict');
    if (record?.version === 1 && record.file === file && hasConflictFields(record) && bytes.equals(conflictBytes(record))) {
      return { kind: 'recorded', record };
    }
    return { kind: 'invalid', reason: 'shape' };
  } catch {
    return { kind: 'invalid', reason: 'json' };
  }
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function noteEvidencePublicationConflict({ runDir, file, rejectedBytes, error }) {
  let diagnostic = `\nrun-codex: ${file}: ${error.message}\n`;
  try {
    const { value: id } = readRecordFact(path.join(runDir, RUN_ID_FILE));
    const runId = id?.version === RUN_ID_VERSION && isRunId(id.runId) && Object.keys(id).length === 2 ? id.runId : null;
    recordEvidenceConflict({
      runDir, file, runId,
      existingSha256: sha256(fs.readFileSync(path.join(runDir, file))),
      rejectedSha256: sha256(rejectedBytes),
    });
  } catch (recordError) {
    diagnostic += `\nrun-codex: ${file}: could not record publication conflict: ${recordError.message}\n`;
  }
  try {
    fs.appendFileSync(path.join(runDir, 'stderr.log'), diagnostic, 'utf8');
  } catch {
    // D33 diagnostics must not replace the publisher's conflict outcome.
  }
}
