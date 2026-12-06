/** The runner owns Plan_80 A2/A4 and OW-098 D24 stop evidence because Codex can write events.jsonl. */
import path from 'node:path';
import { readJsonFileSync } from '../json-file.mjs';
import { AGENTS } from '../write-meta.mjs';
import { readEvents } from '../meta/events.mjs';
import { readSessionActivity } from '../codex-session-log.mjs';

/** Keep the first observed cause separate from the eventual exit and pipe drain. */
export function createStopObservation(onWindows = process.platform === 'win32') {
  let first;
  let exitCode = null;
  let exitSignal = null;
  let childExitObserved = false;
  let exitedBeforeKill = false;
  let lastKill;
  let operatorStop;
  let operatorKill;
  let operatorExit;
  const claim = (trigger, error, observedAt) => {
    if (first) return false;
    first = { trigger, stopped_at: observedAt ?? new Date().toISOString(), process_error: error?.message ?? null };
    return true;
  };
  return {
    observe(trigger, error) {
      return claim(trigger, error);
    },
    acceptOperatorStop({ requestId, acceptedAt }) {
      if (!claim('operator-request', undefined, acceptedAt)) return false;
      operatorStop = { requestId, acceptedAt };
      return true;
    },
    hasAcceptedOperatorStop() {
      return operatorStop !== undefined;
    },
    kill(result) {
      lastKill = result;
      // D24 uses the first kill after acceptance and before the observed child exit.
      if (operatorStop && !operatorExit) operatorKill ??= result;
    },
    exit(code, signal) {
      claim('exit');
      if (operatorStop) operatorExit ??= { code, signal, observedAt: new Date().toISOString() };
      childExitObserved = true;
      // A kill sent after Codex already left (a stream error during the drain) finds no process:
      // taskkill then reports failure for a tree that is gone, which must not read as unverified.
      if (!lastKill) exitedBeforeKill = true;
      exitCode = code;
      exitSignal = signal;
    },
    operatorStopFacts() {
      if (!operatorStop || !operatorKill || !operatorExit) return null;
      const { method, status, error } = operatorKill;
      return { ...operatorStop, kill: { method, status, error }, childExit: { ...operatorExit } };
    },
    snapshot(stdioDrained, elapsedMs) {
      // A settlement no trigger preceded still names its fields: absent keys would read as an
      // older contract, while null says "observed, nothing came first".
      return {
        ...(first ?? { trigger: null, stopped_at: null, process_error: null }),
        exit_code: exitCode,
        signal: exitSignal,
        stdio_drained: stdioDrained,
        elapsed_ms: elapsedMs,
        tree_stop: {
          requested: Boolean(lastKill),
          method: lastKill?.method ?? null,
          status: lastKill?.status ?? null,
          error: lastKill?.error ?? null,
          child_exit_observed: childExitObserved,
          // E13: killing only cmd.exe can leave the 2026-07-31 Codex orphan alive.
          state: !childExitObserved ? 'unverified' : !lastKill || exitedBeforeKill ? 'exited'
            : !onWindows || (lastKill.method === 'taskkill' && lastKill.status === 0)
              ? 'stopped' : 'unverified',
        },
      };
    },
  };
}

/** Observe the result once, before later accounting can see a different file. */
export function buildStopRecord(run, runDir, agent) {
  const cfg = AGENTS[agent];
  if (!cfg) throw new Error(`unknown agent: ${agent}`);
  let resultFile;
  let result;
  try {
    result = readJsonFileSync(path.join(runDir, cfg.result));
  } catch (error) {
    resultFile = error.code === 'ENOENT'
      ? { state: 'missing' }
      : error instanceof SyntaxError || error.cause instanceof SyntaxError
        ? { state: 'malformed' }
        : { state: 'unreadable', error: error.message };
  }
  if (!resultFile) resultFile = { state: Boolean(result) && cfg.filled(result) ? 'filled' : 'unfilled' };
  const threadId = readEvents(runDir).session_id;
  const session = readSessionActivity({
    threadId,
    startedAt: threadId ? readJsonFileSync(path.join(runDir, 'status.json')).started_at : undefined,
    referenceAt: run.stop?.stopped_at,
  });
  return { version: 2, ...run.stop, arrivals: run.arrivals, result_file: resultFile, session,
    watchdog: run.watchdog ?? null };
}
