/**
 * Owns every exit code the runner returns.
 * Plan_60 D2a: a new status took code 4, already the released --no-wait outcome, because the codes
 * were literals scattered over six modules.
 */
export const EXIT = Object.freeze({
  OK: 0,          // OW-098 D5: a first call only confirms launch, while a call that waited for or attached to a finished run confirms the contract through its artifacts.
  FAIL: 1,        // the run failed, or a pre-flight refusal: the order was right, the host or tree was not
  USAGE: 2,       // argument error: the order itself must be rewritten
  LIMIT: 3,       // ChatGPT quota exhausted; not a task failure
  PENDING: 4,     // --no-wait only: the run is still in progress, or no run exists (a call outcome, not a status)
  UNAVAILABLE: 5, // Codex signed out (a PATH miss is a free refusal, Plan_78 D5); hand the task to the next executor
  CAPACITY: 6,    // the selected model is at capacity, not a task failure; wait or change the role's model, then retry once; a second time, hand the task to the next executor
});

export const EXIT_SUMMARIES = Object.freeze({
  OK: 'A first call only confirms launch, while a call that waited for or attached to a finished run confirms the contract through its artifacts.',
  FAIL: 'The run failed, or preflight refused a valid order because of the host or tree.',
  USAGE: 'An argument error requires rewriting the order.',
  LIMIT: 'ChatGPT quota is exhausted without a task failure.',
  PENDING: 'With --no-wait only, this call outcome indicates a run in progress or no run.',
  UNAVAILABLE: 'Codex is signed out, so hand off to the next executor (a PATH miss is a free refusal).',
  CAPACITY: 'Model capacity prevents execution, so wait or switch the role model, retry once, and hand off if capacity is still unavailable.',
});
