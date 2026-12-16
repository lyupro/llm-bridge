/** Records existing launch sites so OW-098 D47 can stop new ones during migration. */
export const PENDING_LAUNCHES = Object.freeze({
  // tests/runner
  'tests/runner/advice-gate.test.mjs': 2,
  'tests/runner/advisor-ledger-flow.test.mjs': 1,
  'tests/runner/advisor-run.test.mjs': 2,
  'tests/runner/arbiter-run.test.mjs': 1,
  'tests/runner/codex-home-root-guard-launcher.test.mjs': 2,
  'tests/runner/continuation-grant.test.mjs': 2,
  'tests/runner/crash-boundary.test.mjs': 1,
  'tests/runner/crash-close-record.test.mjs': 1,
  'tests/runner/crash-fail-close.test.mjs': 1,
  'tests/runner/deadline.test.mjs': 1,
  'tests/runner/order-claim-race.test.mjs': 2,
  'tests/runner/order-invocation.test.mjs': 1,
  'tests/runner/phase.test.mjs': 2,
  'tests/runner/pre-start-fixtures.mjs': 1,
  'tests/runner/pre-start.test.mjs': 2,
  'tests/runner/recommission-route.test.mjs': 1,
  'tests/runner/recovery-policy-launch.test.mjs': 1,
  'tests/runner/refusal-action.test.mjs': 2,
  'tests/runner/resume-launch-run.test.mjs': 1,
  'tests/runner/retired-root-refusal.test.mjs': 1,
  'tests/runner/run-contract-fixtures.mjs': 1,
  'tests/runner/sandbox-gate.test.mjs': 4,
  'tests/runner/sandbox-texts.test.mjs': 2,
  'tests/runner/scope-flag-origin.test.mjs': 1,
  'tests/runner/scope-new-existing.test.mjs': 1,
  'tests/runner/scope.test.mjs': 1,
  'tests/runner/shell-unsafe.test.mjs': 2,
  'tests/runner/task-file.test.mjs': 1,
  'tests/runner/task-input.test.mjs': 4,
  'tests/runner/task-prompt.test.mjs': 1,
});

export const LAUNCH_EXEMPTIONS = Object.freeze([
  Object.freeze({
    file: 'tests/account-root/account-root.test.mjs',
    count: 1,
    call: "spawnSync(process.execPath, args, { env: systemEnv, encoding: 'utf8', windowsHide: true, timeout: 15_000 })",
    reason: 'The refusal tests must pass invalid preload URLs directly to prove that the preload rejects them before entry execution.',
  }),
  Object.freeze({
    file: 'tests/cli/stop.test.mjs',
    count: 1,
    call: "spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
    reason: 'The stop test needs a live PID. The inline timer imports and starts nothing.',
  }),
]);
