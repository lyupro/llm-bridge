/**
 * OW-130 D1 limits each run's test-file concurrency to preserve host CPU capacity.
 */
export function testConcurrency(parallelism) {
  return Math.max(1, Math.min(8, Math.floor(parallelism / 4)));
}

export function testRunnerArguments({ reporters, pattern, parallelism }) {
  return ['--test', `--test-concurrency=${testConcurrency(parallelism)}`, ...reporters, '--', pattern];
}
