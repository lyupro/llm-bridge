/** OW-098 D24 lets the stop command publish a request under the gate and wait for the worker outside it. */
import { setTimeout as sleep } from 'node:timers/promises';
import { readAttemptOwner } from '../meta/run-attempt-owner.mjs';
import { attemptOwnerDeparture } from '../meta/run-liveness.mjs';
import { IDENTITY_DEAD, IDENTITY_FOREIGN } from '../process-identity.mjs';
import { newRunId } from './run-id.mjs';
import { publishStopRequest } from './stop-request.mjs';

const STOP_WAIT_MS = 90_000;
const STOP_POLL_MS = 1_000;

export function requestMarkedStopUnderGate(runDir, gate, now) {
  const owner = readAttemptOwner(runDir);
  if (owner.kind !== 'present' || owner.value.runId !== gate.runId) {
    throw new Error('Attempt owner changed before the stop request could be published');
  }
  const { record } = publishStopRequest(runDir, gate, {
    ownerGeneration: owner.value.generation,
    requestId: newRunId(),
    requestedAt: now().toISOString(),
  });
  return record;
}

function ownerDeparted(runDir, runId, identityOptions) {
  const owner = readAttemptOwner(runDir);
  if (owner.kind !== 'present' || owner.value.runId !== runId) return false;
  const identity = attemptOwnerDeparture(owner.value.owner, identityOptions);
  return identity === IDENTITY_DEAD || identity === IDENTITY_FOREIGN;
}

export async function waitForMarkedStop(runDir, request, {
  inspect, settle, identityOptions, onRequested,
  waitMs = STOP_WAIT_MS, pollMs = STOP_POLL_MS,
  monotonicNow = () => performance.now(), waitForPoll = sleep,
}) {
  onRequested(`Stop requested for run ${runDir} (request ${request.requestId}).`);
  const deadline = monotonicNow() + waitMs;
  for (;;) {
    const { answer, pending, error } = inspect();
    if (answer) return answer;
    const departed = !error && !pending && monotonicNow() < deadline &&
      ownerDeparted(runDir, request.runId, identityOptions);
    if (pending || departed) {
      const settled = await settle();
      if (settled) return settled;
    }

    const remaining = deadline - monotonicNow();
    if (remaining <= 0) break;
    await waitForPoll(Math.min(pollMs, remaining));
  }
  return {
    exitCode: 1,
    output: 'Stop requested; the worker has not answered yet. Wait with attach, or repeat stop.',
  };
}
