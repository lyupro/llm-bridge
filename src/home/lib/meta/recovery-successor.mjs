/**
 * The single reader of the parent -> automatic child relationship (Plan_80 E18).
 * Reads artifacts only: never writes or creates folders.
 */
import fs from 'node:fs';
import path from 'node:path';
import { isRunId } from '../runner/run-id.mjs';
import { readJson } from './paths.mjs';
import { abortedPreStart, automaticChildMarker } from './pre-start.mjs';
import { readRunAttemptId, RUN_ID_SOURCE } from './run-attempt-id.mjs';
import { isIsoTimestamp } from './run-settlement.mjs';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = (reason) => ({ state: 'invalid', reason });
const IDENTITY_KEYS = [
  'order_id', 'agent', 'slug', 'repo', 'phase', 'task_hash', 'task_hash_scheme', 'continued_from',
];

function readRecoveryPointer(parentStatus, run) {
  if (!isObject(parentStatus)) return invalid('parent-status-unreadable');
  if (!Object.hasOwn(parentStatus, 'recovery')) return { state: 'none' };

  const pointer = parentStatus.recovery;
  if (!isObject(pointer)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(pointer))
    || pointer.automatic !== true
    || typeof pointer.child !== 'string' || pointer.child.length === 0) return invalid('pointer-shape');
  const hasChildRunId = Object.hasOwn(pointer, 'child_run_id');
  const childRunId = hasChildRunId ? pointer.child_run_id : null;
  if (hasChildRunId && !isRunId(childRunId)) return invalid('pointer-shape');
  const child = pointer.child;
  if (/[\\/]/.test(child) || child === '.' || child === '..' || child === run) return invalid('child-name');
  return { state: 'valid', child, childRunId, reservedAt: pointer.reserved_at };
}

export function readRecoveryReservation(runsRoot, run) {
  // OW-098 7.4h repair compares the recorded reservation even when the child directory is absent.
  const pointer = readRecoveryPointer(readJson(path.join(runsRoot, run, 'status.json')), run);
  if (pointer.state !== 'valid') return pointer;
  if (pointer.childRunId === null || !isIsoTimestamp(pointer.reservedAt)) return invalid('pointer-shape');
  return { state: 'valid', childRunId: pointer.childRunId };
}

export function recoverySuccessor(runsRoot, run) {
  const parentStatus = readJson(path.join(runsRoot, run, 'status.json'));
  const pointer = readRecoveryPointer(parentStatus, run);
  if (pointer.state !== 'valid') return pointer;

  const { child, childRunId } = pointer;
  const childDir = path.join(runsRoot, child);
  let childStatus;
  try {
    if (!fs.statSync(childDir).isDirectory()) return invalid('child-missing');
    childStatus = readJson(path.join(childDir, 'status.json'));
  } catch {
    return invalid('child-missing');
  }
  if (!isObject(childStatus)) return invalid('child-missing');
  if (!automaticChildMarker(childStatus) || childStatus.recovery.parent !== run) {
    return invalid('child-marker');
  }
  if (IDENTITY_KEYS.some((key) => Object.hasOwn(parentStatus, key) !== Object.hasOwn(childStatus, key)
    || parentStatus[key] !== childStatus[key])) return invalid('identity');
  // OW-098 D20 binds the published child link to its recorded run attempt.
  if (childRunId !== null) {
    try {
      const { source, runId } = readRunAttemptId({ runDir: childDir });
      if (source !== RUN_ID_SOURCE.RECORDED || runId !== childRunId) return invalid('child-run-id');
    } catch {
      return invalid('child-run-id');
    }
  }
  return { state: 'valid', child, childDir, childRunId, started: !abortedPreStart(childDir) };
}
