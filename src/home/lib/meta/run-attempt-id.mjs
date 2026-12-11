/** Reads the stable ID of a run attempt under OW-098 D18. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isMarkedRunDirName, isRunId, RUN_ID_FILE, RUN_ID_VERSION } from '../runner/run-id.mjs';
import { readRecordFact } from './record-fact.mjs';

export const RUN_ID_READER_REASON = Object.freeze({
  MISSING: 'missing',
  UNREADABLE: 'unreadable',
  INVALID: 'invalid',
  UNSUPPORTED_VERSION: 'unsupported_version',
  INCONSISTENT_REGISTRATION: 'inconsistent_registration',
});

export const RUN_ID_SOURCE = Object.freeze({
  RECORDED: 'recorded',
  LEGACY: 'legacy',
});

export const LEGACY_RUN_ID_PREFIX = 'legacy-v1-';

function directoryEntryName(parentDir, name) {
  const entries = fs.readdirSync(parentDir);
  if (entries.includes(name)) return name;

  const foldedName = name.toLowerCase();
  const matches = entries.filter((entry) => entry.toLowerCase() === foldedName);
  if (matches.length !== 1) {
    throw new Error(`Expected one directory entry for ${path.join(parentDir, name)}, found ${matches.length}`);
  }
  return matches[0];
}

export function canonicalProjectName(projectDir) {
  const projectPath = path.resolve(projectDir);
  return directoryEntryName(path.dirname(projectPath), path.basename(projectPath));
}

function failure(reason) {
  return Object.freeze({ runId: null, source: null, reason });
}

export function readRunAttemptId({ runDir, names }) {
  if (!fs.statSync(runDir).isDirectory()) throw new Error(`Run path is not a directory: ${runDir}`);

  const runPath = path.resolve(runDir);
  const projectPath = path.dirname(runPath);
  const storePath = path.dirname(projectPath);
  const projectName = names === undefined ? canonicalProjectName(projectPath) : names.projectName;
  const projectDir = path.join(storePath, projectName);
  const runName = names === undefined ? directoryEntryName(projectDir, path.basename(runPath)) : names.runName;
  const file = path.join(projectDir, runName, RUN_ID_FILE);

  if (!isMarkedRunDirName(runName)) {
    // D18 treats any run ID entry in a legacy folder as inconsistent, even a dangling link.
    if (fs.lstatSync(file, { throwIfNoEntry: false })) return failure(RUN_ID_READER_REASON.INCONSISTENT_REGISTRATION);
    const hash = createHash('sha256').update(JSON.stringify([projectName, runName]), 'utf8').digest('hex');
    return Object.freeze({ runId: LEGACY_RUN_ID_PREFIX + hash, source: RUN_ID_SOURCE.LEGACY, reason: null });
  }

  const fact = readRecordFact(file);
  if (fact.kind === 'absent') {
    const entry = fs.lstatSync(file, { throwIfNoEntry: false });
    return failure(entry ? RUN_ID_READER_REASON.UNREADABLE : RUN_ID_READER_REASON.MISSING);
  }
  if (fact.kind === 'unreadable') return failure(RUN_ID_READER_REASON.UNREADABLE);
  if (fact.kind === 'invalid') return failure(RUN_ID_READER_REASON.INVALID);

  const { value } = fact;
  if (value.version !== RUN_ID_VERSION) return failure(RUN_ID_READER_REASON.UNSUPPORTED_VERSION);
  if (Object.keys(value).length !== 2 || !Object.hasOwn(value, 'version') ||
      !Object.hasOwn(value, 'runId') || !isRunId(value.runId)) return failure(RUN_ID_READER_REASON.INVALID);
  return Object.freeze({ runId: value.runId, source: RUN_ID_SOURCE.RECORDED, reason: null });
}
