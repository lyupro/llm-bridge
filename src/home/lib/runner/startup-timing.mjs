/**
 * OW-150 (2026-12-22): three of four simultaneous starts refused at the setup lock.
 * Across 974 live checks, the median was 2.0 s and the maximum was 18.0 s.
 * Registration took up to 9.4 s, and at most six starts arrived in 30 s. At those
 * maxima, six starts with two cold modes need 85.5 s including handoffs, so launch
 * can wait up to 90 s for setup while reserving 20 s for admission and handoff.
 * The 115 s deadline fits under the documented 120 s shell default. Doctor reserves
 * 32 s for one bounded attempt and its cleanup, and purge checks the lock once.
 * Independent pauses prevent starts from retrying in step. Notices mark longer waits.
 * These values are fixed because they depend on the shell and process cleanup limits.
 */
import { performance } from 'node:perf_hooks';

export const LAUNCH_PROBE_TIMEOUT_MS = 30_000;

export const STARTUP_TIMING = Object.freeze({
  deadlineMs: 115_000,
  launchSetupWaitMs: 90_000,
  launchReserveMs: 20_000,
  doctorSetupWaitMs: 55_000,
  doctorReserveMs: 32_000,
  purgeSetupWaitMs: 0,
  orderClaimWaitMs: 60_000,
  // 10 s for taskkill, 5 s stop grace, and 2 s close grace.
  subprocessCleanupMs: 17_000,
  setupPauseMinMs: 300,
  setupPauseMaxMs: 500,
  waitingNoticesMs: Object.freeze([5_000, 30_000, 60_000]),
});

export function startStartupDeadline({ inheritedMs, clock = () => performance.now() } = {}) {
  if (inheritedMs !== undefined && (!Number.isFinite(inheritedMs) || inheritedMs < 0)) {
    throw new TypeError('inheritedMs must be a nonnegative finite number');
  }
  const budgetMs = Math.min(inheritedMs ?? STARTUP_TIMING.deadlineMs, STARTUP_TIMING.deadlineMs);
  const startedAt = clock();
  const elapsed = () => clock() - startedAt;
  return {
    budgetMs,
    remaining: () => Math.max(0, budgetMs - elapsed()),
    elapsed,
  };
}

export function setupWaitMs(operation, deadline) {
  switch (operation) {
    case 'launch':
      return Math.max(0, Math.min(STARTUP_TIMING.launchSetupWaitMs, deadline.remaining() - STARTUP_TIMING.launchReserveMs));
    case 'doctor':
      return Math.max(0, Math.min(STARTUP_TIMING.doctorSetupWaitMs, deadline.remaining() - STARTUP_TIMING.doctorReserveMs));
    case 'purge':
      return STARTUP_TIMING.purgeSetupWaitMs;
    default:
      throw new TypeError(`Unknown startup operation: ${operation}`);
  }
}

export function orderWaitMs(deadline) {
  return Math.min(STARTUP_TIMING.orderClaimWaitMs, deadline.remaining());
}

export function roomForSubprocess(deadline, timeoutMs) {
  return deadline.remaining() >= timeoutMs + STARTUP_TIMING.subprocessCleanupMs;
}

export function setupPauseMs(random = Math.random) {
  const { setupPauseMinMs, setupPauseMaxMs } = STARTUP_TIMING;
  return setupPauseMinMs + random() * (setupPauseMaxMs - setupPauseMinMs);
}
