/** OW-098 D24 polls for an addressed stop request without delaying the worker on a busy attempt gate. */
import fs from 'node:fs';
import path from 'node:path';
import { stopRequestFile } from '../meta/run-stop-request.mjs';
import { tryAttemptGate } from './attempt-gate.mjs';
import { acceptStopRequest } from './stop-request.mjs';

export function createStopRequestPoller({ runDir, credential, observation, isChildActive, onAccepted, deps = {} }) {
  const stat = deps.lstatSync ?? fs.lstatSync;
  const tryGate = deps.tryAttemptGate ?? tryAttemptGate;
  let stopped = credential == null;
  let inFlight;
  let lastError = null;

  async function attempt() {
    if (stopped) return;
    const { runId, generation, role } = credential;
    const file = path.join(runDir, stopRequestFile(generation));
    if (!stat(file, { throwIfNoEntry: false })) return;
    const gate = await tryGate({ runDir, runId, role });
    if (!gate.gated) return;

    let result;
    try {
      if (stopped) return;
      result = acceptStopRequest(runDir, gate, { credential, observation, isChildActive });
      if (result.accepted) stopped = true;
    } finally {
      await gate.release();
    }
    if (result.accepted) await onAccepted({ requestId: result.requestId, acceptedAt: result.acceptedAt });
  }

  return {
    tick() {
      if (stopped || inFlight) return;
      inFlight = Promise.resolve().then(attempt).catch((error) => {
        lastError = error;
      }).finally(() => {
        inFlight = null;
      });
    },
    stop() {
      stopped = true;
    },
    async drain() {
      await inFlight;
    },
    get lastError() {
      return lastError;
    },
  };
}
