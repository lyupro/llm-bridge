/** Builds and publishes the stdin send evidence for one attempt (OW-098 D29/D30). */
import fs from 'node:fs';
import path from 'node:path';
import { readRecordFact } from '../meta/record-fact.mjs';
import { PUBLISH_CONFLICT, publishRunBytesOnce } from '../publish-once.mjs';
import { noteEvidencePublicationConflict } from './evidence-conflict.mjs';
import { isRunId, RUN_ID_FILE, RUN_ID_VERSION } from './run-id.mjs';

const FILE = 'send-evidence.json';

function note(runDir, message) {
  try {
    fs.appendFileSync(path.join(runDir, 'stderr.log'), `\nrun-codex: ${FILE}: ${message}\n`, 'utf8');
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
    return publishRunBytesOnce(path.join(runDir, FILE), bytes);
  } catch (error) {
    if (error.code === PUBLISH_CONFLICT) {
      noteEvidencePublicationConflict({ runDir, file: FILE, rejectedBytes: bytes, error });
      return { outcome: 'conflict' };
    }
    note(runDir, error.message);
    return { outcome: 'failed' };
  }
}
