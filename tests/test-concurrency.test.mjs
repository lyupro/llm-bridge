import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { testChildLaunch } from '../scripts/run-tests.mjs';
import { testConcurrency, testRunnerArguments } from '../scripts/test-concurrency.mjs';

const preload = 'file:///test/account-root/preload.mjs?profile=private&root=suite';

test('test-file concurrency floors a quarter of host parallelism and stays between one and eight', () => {
  const cases = [
    [1, 1], [2, 1], [3, 1], [4, 1], [7, 1], [8, 2],
    [16, 4], [32, 8], [33, 8], [64, 8], [128, 8],
  ];
  for (const [parallelism, expected] of cases) {
    assert.equal(testConcurrency(parallelism), expected, `parallelism ${parallelism}`);
  }
});

test('full-run arguments contain one cap and preserve reporter order', () => {
  const reporters = [
    '--test-reporter=spec', '--test-reporter-destination=stdout',
    '--test-reporter=tap', '--test-reporter-destination=summary.tap',
  ];
  const pattern = 'tests/**/*.test.mjs';
  assert.deepEqual(testRunnerArguments({ preload, reporters, pattern, parallelism: 32 }), [
    '--import', preload, '--test', '--test-concurrency=8',
    '--test-reporter=spec', '--test-reporter-destination=stdout',
    '--test-reporter=tap', '--test-reporter-destination=summary.tap',
    '--', 'tests/**/*.test.mjs',
  ]);
});

test('filtered-run arguments contain one cap and keep the exact file pattern', () => {
  const pattern = 'tests/test-concurrency.test.mjs';
  assert.deepEqual(testRunnerArguments({ preload, reporters: [], pattern, parallelism: 16 }), [
    '--import', preload, '--test', '--test-concurrency=4', '--', 'tests/test-concurrency.test.mjs',
  ]);
});

test('test runner arguments refuse a missing account profile preload', () => {
  const options = { reporters: [], pattern: 'tests/sample.test.mjs', parallelism: 8 };
  const error = { name: 'TypeError', message: /requires an account profile preload URL/ };
  assert.throws(() => testRunnerArguments(options), error);
  assert.throws(() => testRunnerArguments({ ...options, preload: '' }), error);
});

test('a concurrency environment variable cannot raise the host cap', (t) => {
  const key = 'LLM_BRIDGE_TEST_CONCURRENCY';
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  process.env[key] = '64';

  assert.deepEqual(testRunnerArguments({ preload, reporters: [], pattern: 'tests/sample.test.mjs', parallelism: 8 }), [
    '--import', preload, '--test', '--test-concurrency=2', '--', 'tests/sample.test.mjs',
  ]);
});

test('a pattern resembling a Node option stays after the option separator', () => {
  const pattern = '--test-concurrency=64';
  assert.deepEqual(testRunnerArguments({ preload, reporters: [], pattern, parallelism: 32 }), [
    '--import', preload, '--test', '--test-concurrency=8', '--', '--test-concurrency=64',
  ]);
});

test('the only Node spawn in the package test runner uses the capped arguments', () => {
  const source = readFileSync(new URL('../scripts/run-tests.mjs', import.meta.url), 'utf8');
  assert.equal([...source.matchAll(/\bspawnSync\s*\(\s*process\.execPath\b/g)].length, 1);
  assert.match(
    source,
    /\bconst\s+\{\s*args\s*,\s*options\s*\}\s*=\s*testChildLaunch\(\s*\{[^{}]*\}\s*\);\s*const\s+result\s*=\s*spawnSync\(\s*process\.execPath\s*,\s*args\s*,\s*options\s*\)/,
    'the only Node spawn must receive the arguments returned by testChildLaunch',
  );

  const reporters = ['--test-reporter=spec', '--test-reporter-destination=stdout'];
  const parallelism = 16;
  for (const pattern of [undefined, 'tests/test-concurrency.test.mjs']) {
    const { args } = testChildLaunch({
      env: {}, isolatedRoots: [], testTmpRoot: 'test-tmp', preload, reporters, pattern, parallelism,
    });
    assert.deepEqual(args, testRunnerArguments({
      preload, reporters, pattern: pattern ?? 'tests/**/*.test.mjs', parallelism,
    }));
  }
});
