/** OW-150 D2: collects per-launch timing evidence for the existing status writes. */

export function startupMark(read) {
  // OW-150 D2 timing evidence is advisory, including failures of the record builder itself.
  try { return read(); } catch { return undefined; }
}

function duration(start, end) {
  if (Number.isFinite(start) && Number.isFinite(end)) return end - start;
}

function milliseconds(fields) {
  return Object.fromEntries(Object.entries(fields)
    .filter(([, value]) => Number.isFinite(value) && value >= 0)
    .map(([key, value]) => [key, Math.round(value)]));
}

export function collectStartup({ deadline, claim, availability, check, setup, remaining }) {
  return {
    ...milliseconds({
      deadline_ms: deadline?.budgetMs,
      order_claim_wait_ms: duration(claim?.started, claim?.acquired),
      availability_check_ms: duration(availability?.started, availability?.checked),
      setup_lock_wait_ms: duration(setup?.started, setup?.acquired),
      setup_lock_limit_ms: setup?.limitMs,
      live_check_ms: duration(check?.started, check?.checked),
      remaining_at_admission_ms: remaining,
    }),
    ...(typeof setup?.acquiredAt === 'string' && Number.isFinite(Date.parse(setup.acquiredAt))
      ? { setup_lock_acquired_at: setup.acquiredAt } : {}),
    ...(typeof setup?.key === 'string' && /^[0-9a-f]{64}$/.test(setup.key) ? { setup_key: setup.key.slice(0, 12) } : {}),
  };
}

export function finishStartup(startup, deadline, setup) {
  return {
    ...startup,
    ...milliseconds({
      setup_lock_hold_ms: duration(setup?.acquired, setup?.released),
      total_ms: startupMark(() => deadline.elapsed()),
    }),
  };
}
