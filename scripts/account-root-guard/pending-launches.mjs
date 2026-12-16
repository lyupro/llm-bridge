/** Records existing launch sites so OW-098 D47 can stop new ones during migration. */
export const PENDING_LAUNCHES = Object.freeze({});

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
  Object.freeze({
    file: 'tests/runner/pre-start.test.mjs',
    count: 1,
    call: "spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
    reason: 'The busy refusal needs a live PID. The inline timer imports no modules and only keeps the PID alive.',
  }),
]);
