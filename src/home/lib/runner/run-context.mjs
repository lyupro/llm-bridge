/**
 * Holds the process-local context of the run in progress.
 *
 * Both halves of the program write here — launcher() and worker() each announce the run they
 * are working on. The crash handler in run-codex.mjs reads it to name the run that just died.
 * The state lives behind functions rather than exported variables because an ES module cannot
 * reassign a binding it imported: as a plain `let` shared across files the crash handler would
 * always have read null and lost the one report a crash is supposed to leave behind.
 */
import path from 'node:path';
import { publishRunBytesOnce } from '../publish-once.mjs';

export const REPLY_OUTCOME = Object.freeze({
  CONSOLE: 'console',
  PUBLISHED: 'published',
  EXISTING: 'existing',
  FAILED: 'failed',
});

let workerDir = null;
let replyProven = false;
let currentRun = null;
let currentAgent = null;
// OW-098 7.4f1: the current folder can be known before registration or admission succeeds.
let ownedAttemptDir = null;
const attemptCredentials = new Map();

export function recordAttemptCredential(dir, credential) {
  attemptCredentials.set(path.resolve(dir), credential);
}

export function attemptCredentialFor(dir) {
  return attemptCredentials.get(path.resolve(dir)) ?? null;
}

/**
 * Points the worker at its run folder at CLI entry and when it adopts a child, so emitReply()
 * answers into reply.txt for that run.
 */
export function setWorkerDir(dir) {
  if (workerDir !== dir) replyProven = false;
  if (currentRun !== dir) ownedAttemptDir = null;
  workerDir = dir;
  currentRun = dir;
}

/** The run this process is working on, for anything that has to report it. */
export function setRun(dir, agent) {
  if (currentRun !== dir) ownedAttemptDir = null;
  currentRun = dir;
  currentAgent = agent;
}

/**
 * The worker moves to an automatic continuation child with this one call, so the reply,
 * crash handler and run identity can never point at different runs (Plan_80 E17, A12 trap).
 */
export function adoptRun(dir, agent) {
  if (workerDir === null) throw new Error('adoptRun is for the worker half only');
  setWorkerDir(dir);
  currentAgent = agent;
}

export const getRun = () => ({ dir: currentRun, agent: currentAgent });

export function ownAttempt(dir) {
  ownedAttemptDir = dir;
}

export function releaseAttempt(dir) {
  if (ownedAttemptDir === dir) ownedAttemptDir = null;
}

export function ownsAttempt(dir) {
  return typeof dir === 'string' && ownedAttemptDir === dir;
}

// OW-098 D21: proof belongs to the worker that observed publication for this run.
export function replyProvenFor(dir) {
  return replyProven && dir === workerDir;
}

// OW-067, Plan_81: a failure without a verdict may inform the launcher, never publish reply.txt.
export function emitDiagnostic(text) {
  if (!workerDir) console.log(text);
}

/**
 * Where the reply goes. The launcher prints it, because its stdout IS the dispatcher's
 * contract. The worker has no stdout at all — it is spawned with stdio 'ignore', since a
 * pipe nobody drains fills up and stalls the run it was supposed to outlive — so it leaves
 * the same text in reply.txt and the launcher prints that. Identical bytes either way.
 */
export function emitReply(text) {
  if (!workerDir) {
    console.log(text);
    return { outcome: REPLY_OUTCOME.CONSOLE };
  }
  try {
    const { outcome } = publishRunBytesOnce(path.join(workerDir, 'reply.txt'), Buffer.from(`${text}\n`, 'utf8'));
    if (outcome === REPLY_OUTCOME.PUBLISHED || outcome === REPLY_OUTCOME.EXISTING) replyProven = true;
    return { outcome };
  } catch (error) {
    // OW-098 D20: the result tells the caller whether the reply is proven saved. If the disk
    // is gone or publication otherwise fails, the verdict stays on disk and the attempt is retryable.
    return { outcome: REPLY_OUTCOME.FAILED, code: error?.code ?? null };
  }
}
