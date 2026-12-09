/**
 * Owns the worker generation a Git-read key is bound to.
 *
 * Plan_85 D35: a crashed worker's PID can be reused and a leftover heartbeat looks fresh, so a key is
 * honoured only while the exact process that activated it is positively identified, never on fail-open.
 */
import { IDENTITY_ALIVE, processIdentity } from '../process-identity.mjs';

export function validateWorkerGeneration(worker) {
  if (worker === null || typeof worker !== 'object'
    || ![Object.prototype, null].includes(Object.getPrototypeOf(worker))
    || Reflect.ownKeys(worker).length !== 2
    || !Object.hasOwn(worker, 'pid') || !Object.hasOwn(worker, 'processStartedAt')) {
    throw new TypeError('Invalid git binding field: worker');
  }
  const { pid, processStartedAt } = worker;
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(processStartedAt)) {
    throw new TypeError('Invalid git binding field: worker');
  }
  return { pid, processStartedAt };
}

export function currentWorkerGeneration() {
  const pid = process.pid;
  // The same clock origin worker-admission records; an OS probe from inside the worker needs a
  // PowerShell child and refused real advisor runs in tests/runner/advisor-ledger-flow.test.mjs.
  const processStartedAt = performance.timeOrigin;
  if (!Number.isFinite(processStartedAt)) throw new Error('worker-identity-unavailable');
  return { pid, processStartedAt };
}

export function workerGenerationIdentity({ pid, processStartedAt }, runDir, identity) {
  return processIdentity({
    ...identity, runDir, pid, status: { process_started_at: processStartedAt }, ignoreHeartbeat: true,
  });
}

export function workerGenerationIsAlive(worker, runDir, identity) {
  return workerGenerationIdentity(worker, runDir, identity) === IDENTITY_ALIVE;
}
