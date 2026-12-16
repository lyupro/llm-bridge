/** Verifies that OW-134a shadows installed Codex and refuses launches outside the suite fixture roots. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { testChildLaunch } from '../scripts/run-tests.mjs';
import { resolveCommandOnPath } from '../src/home/lib/command-path.mjs';
import { codexSpawnSpec, spawnCaptured } from '../src/home/lib/runner/codex-cmd.mjs';
import { probeCodexAvailability } from '../src/home/lib/runner/codex-availability.mjs';
import { assertSuiteCodex, CodexSuiteGuardError } from '../src/home/lib/runner/codex-suite-guard.mjs';
import { makeTempTree } from './temp-tree.mjs';

const shim = fileURLToPath(new URL('./fixtures/codex-suite-shim', import.meta.url));
const fakeName = process.platform === 'win32' ? 'codex.cmd' : 'codex';
const marker = 'LLM_BRIDGE_TEST_CODEX_SHIM';
const refusal = /^codex-suite-guard: refusing to start codex/;

test('the suite resolver finds the failing shim first and the shim provides no usable output', async () => {
  assert.equal(process.env[marker], shim);
  assert.equal(process.env.PATH.split(path.delimiter)[0], shim);
  const resolved = resolveCommandOnPath('codex');
  assert.ok(resolved);
  assert.equal(path.relative(path.join(shim, fakeName), resolved), '');
  const { command, args, options } = codexSpawnSpec(['--version']);
  const result = await spawnCaptured(command, args, {
    ...options, cwd: makeTempTree('suite-shim-cwd-'), encoding: 'utf8', timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.trimEnd(), 'codex-suite-shim: the test suite must not start the real codex; install a test fake');
});

test('the guard accepts a suite fixture and refuses an outside fake before either capture or availability launches it', async (t) => {
  const inside = makeTempTree('suite-shim-inside-');
  const outside = makeTempTree('suite-shim-outside-');
  // Both trees come from the shared helper; narrowing the guard's fixture root to `inside` for the
  // duration of this test makes `outside` a sibling it must refuse, without a tree born outside the suite.
  const suiteTmp = process.env.LLM_BRIDGE_TEST_TMP;
  process.env.LLM_BRIDGE_TEST_TMP = inside;
  t.after(() => { process.env.LLM_BRIDGE_TEST_TMP = suiteTmp; });
  for (const root of [inside, outside]) {
    fs.writeFileSync(path.join(root, fakeName), '', { encoding: 'utf8', mode: 0o755 });
  }
  const env = (root) => ({ PATH: root, PATHEXT: '.CMD' });
  assert.doesNotThrow(() => assertSuiteCodex(env(inside)));

  const expected = { constructor: CodexSuiteGuardError, message: refusal };
  assert.throws(() => assertSuiteCodex(env(outside)), expected);
  const { command, args, options } = codexSpawnSpec(['--version']);
  assert.throws(() => spawnCaptured(command, args, { ...options, env: env(outside), timeout: 500 }), expected);
  await assert.rejects(probeCodexAvailability({ env: env(outside) }), expected);

  const outsidePinned = codexSpawnSpec(['--version'], process.platform, path.join(outside, fakeName));
  assert.throws(() => spawnCaptured(outsidePinned.command, outsidePinned.args, {
    ...outsidePinned.options, env: env(shim), timeout: 500,
  }), expected);

  const shimPinned = codexSpawnSpec(['--version'], process.platform, path.join(shim, fakeName));
  const outsideEnv = { PATH: [outside, path.dirname(process.execPath)].join(path.delimiter), PATHEXT: '.EXE;.CMD' };
  const pinnedResult = await spawnCaptured(shimPinned.command, shimPinned.args, {
    ...shimPinned.options, env: outsideEnv, cwd: inside, encoding: 'utf8', timeout: 10_000,
  });
  assert.ifError(pinnedResult.error);
  assert.equal(pinnedResult.status, 1);
  assert.equal(pinnedResult.stdout, '');
  assert.equal(pinnedResult.stderr.trimEnd(), 'codex-suite-shim: the test suite must not start the real codex; install a test fake');

  const previous = process.env[marker];
  delete process.env[marker];
  try {
    assert.doesNotThrow(() => assertSuiteCodex(env(outside)));
  } finally {
    process.env[marker] = previous;
  }
});

test('the same runner builds the guarded environment for default and one-file arguments', () => {
  const inheritedPath = path.join(path.dirname(shim), 'inherited-bin');
  const oneFile = 'tests/codex-suite-shim.test.mjs';
  for (const [pattern, expected] of [[undefined, 'tests/**/*.test.mjs'], [oneFile, oneFile]]) {
    const launch = testChildLaunch({
      env: { Path: inheritedPath, Pathext: '.EXE', [marker]: 'stale-shim' },
      isolatedRoots: [['CODEX_HOME', 'isolated-codex-home']],
      testTmpRoot: process.env.LLM_BRIDGE_TEST_TMP,
      preload: 'file:///test/account-root/preload.mjs?profile=private&root=suite',
      reporters: [], pattern, parallelism: 4,
    });
    assert.equal(launch.args.at(-1), expected);
    assert.equal(launch.options.env[marker], shim);
    assert.deepEqual(launch.options.env.PATH.split(path.delimiter), [shim, inheritedPath]);
    assert.equal(Object.keys(launch.options.env).filter((key) => key.toLowerCase() === 'path').length, 1);
    if (process.platform === 'win32') assert.equal(launch.options.env.PATHEXT, '.EXE;.CMD');
  }
});
