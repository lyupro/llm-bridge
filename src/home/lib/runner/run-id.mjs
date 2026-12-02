/** Names and identifies modern run attempts under OW-098 D18. */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeRunJsonAtomic } from '../atomic-json.mjs';

export const RUN_ID_FILE = 'run-id.json';
export const RUN_ID_VERSION = 1;
export const RUN_FOLDER_MARKER = '.rid1_';

const RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RUN_TIMESTAMP = String.raw`\d{4}-\d{2}-\d{2}_\d{6}`;
const UNMARKED_RUN_PREFIX = new RegExp(`^(${RUN_TIMESTAMP})_`);
const MARKED_RUN_PREFIX = new RegExp(`^${RUN_TIMESTAMP}${RegExp.escape(RUN_FOLDER_MARKER)}.`, 's');

export function newRunId() {
  return randomUUID();
}

export function isRunId(value) {
  return typeof value === 'string' && RUN_ID_PATTERN.test(value);
}

export function markRunDirPath(unmarkedPath) {
  const name = path.basename(unmarkedPath);
  const markedName = name.replace(UNMARKED_RUN_PREFIX, `$1${RUN_FOLDER_MARKER}`);
  if (markedName === name) throw new Error(`Invalid unmarked run directory name: ${name}`);

  const start = unmarkedPath.lastIndexOf(name);
  return unmarkedPath.slice(0, start) + markedName + unmarkedPath.slice(start + name.length);
}

export function isMarkedRunDirName(name) {
  return typeof name === 'string' && MARKED_RUN_PREFIX.test(name);
}

export function publishRunId(runDir, runId) {
  if (!isRunId(runId)) throw new Error('Invalid run ID');

  const file = path.join(runDir, RUN_ID_FILE);
  // D18 publishes only into a reserved folder. The shared writer can create parents and replace files.
  fs.statSync(runDir);
  if (fs.lstatSync(file, { throwIfNoEntry: false })) throw new Error(`Run ID already exists: ${file}`);
  writeRunJsonAtomic(file, { version: RUN_ID_VERSION, runId });
}
