/** Checks the evidence required by the Plan_86 D3 guard. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { codexHomeRootRefusal } from '../../src/home/lib/runner/codex-home-root-guard.mjs';
import { lookupRelease } from '../../src/home/lib/runner/codex-home-root-refusal-releases.mjs';
import { codexSpawnSpec } from '../../src/home/lib/runner/codex-cmd.mjs';
import { PROBE_TIMEOUT_MS } from '../../src/home/lib/runner/codex-availability.mjs';
import { WINDOWS_SANDBOX } from '../../src/home/lib/runner/sandbox-flags.mjs';
import { makeHomeImage } from '../home-image.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { READINESS_RELEASE, WORKER_RELEASE, RELEASE_FILE, writeReleases } from './fixtures/codex-home-root-guard/releases.mjs';

const workerStdout = WORKER_RELEASE.versionLine + '\r\n';
const readinessStdout = READINESS_RELEASE.versionLine + '\r\n';
const completed = (stdout) => ({ status: 0, signal: null, error: null, stdout });

function fixture() {
  const root = makeTempTree('home-root-guard-');
  const repoRoot = path.join(root, '.codex');
  fs.mkdirSync(repoRoot);
  const file = path.join(root, RELEASE_FILE);
  writeReleases(file, WORKER_RELEASE);
  return {
    root, file, repoRoot,
    options: {
      agent: 'codex-build', platform: 'win32', repoRoot, env: { CODEX_HOME: repoRoot },
      codex: { executable: 'C:\\fake bin\\codex.cmd', versionLine: READINESS_RELEASE.versionLine },
      homedir: () => root, run: async () => completed(workerStdout),
      lookup: (input) => lookupRelease({ ...input, file }),
    },
  };
}

test('Plan_86 D3 binds a fresh raw version observation to the worker context', async () => {
  const { file, repoRoot, options } = fixture();
  const env = { CODEX_HOME: repoRoot, PYTHONUTF8: '0', PythonUtf8: '0', PATH: 'fixture-bin' };
  let versionInWorkerContext = workerStdout;
  const running = {
    ...options, env,
    run: async (command, args, spawnOptions) => {
      const expected = codexSpawnSpec(['--version'], 'win32', options.codex.executable);
      captures.push({ command, args, spawnOptions, expected });
      return completed(spawnOptions.cwd === repoRoot && spawnOptions.env.CODEX_HOME === repoRoot &&
        spawnOptions.env.PYTHONUTF8 === '1' ? versionInWorkerContext : readinessStdout);
    },
    lookup: (input) => {
      observations.push(input.stdout);
      return lookupRelease({ ...input, file });
    },
  };
  const captures = [];
  const observations = [];
  const refusal = await codexHomeRootRefusal(running);
  assert.ok(refusal?.text.includes(WORKER_RELEASE.versionLine));
  const resolved = fs.realpathSync.native(repoRoot);
  assert.ok(refusal.text.split('\n').includes(`Resolved repository root: ${resolved}`));
  assert.ok(refusal.text.split('\n').includes(`Resolved Codex home: ${resolved}`));
  writeReleases(file, READINESS_RELEASE);
  assert.equal(await codexHomeRootRefusal(running), null);
  versionInWorkerContext = readinessStdout;
  assert.ok((await codexHomeRootRefusal(running))?.text.includes(READINESS_RELEASE.versionLine));
  assert.deepEqual(observations, [workerStdout, workerStdout, readinessStdout]);
  assert.equal(captures.length, 3);
  for (const { command, args, spawnOptions, expected } of captures) {
    assert.equal(command, expected.command);
    assert.deepEqual(args, expected.args);
    assert.deepEqual(spawnOptions, {
      ...expected.options, cwd: repoRoot, encoding: 'utf8', timeout: PROBE_TIMEOUT_MS,
      env: { CODEX_HOME: repoRoot, PYTHONUTF8: '1', PATH: 'fixture-bin' },
    });
  }
  assert.equal(env.PYTHONUTF8, '0');
  assert.equal(env.PythonUtf8, '0');
});

for (const [label, env] of [['absent', {}], ['empty', { CODEX_HOME: '' }]]) {
  test(`an ${label} CODEX_HOME uses the known OS home fallback`, async () => {
    const { options } = fixture();
    assert.ok(await codexHomeRootRefusal({ ...options, env }));
  });
}

test('a missing Codex identity rejects even for a non-build agent', async () => {
  await assert.rejects(codexHomeRootRefusal({ agent: 'codex-scout', platform: 'win32' }), {
    name: 'TypeError',
    message: 'codexHomeRootRefusal requires the Codex identity from the availability check',
  });
});

test('Plan_86 D3 skips all ineligible or uncertain identities before capture', async () => {
  const { root, repoRoot, options } = fixture();
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  let captures = 0;
  const run = async () => { captures++; return completed(workerStdout); };
  const controls = [
    ...['codex-scout', 'codex-review', 'codex-advisor', 'codex-arbiter'].map((agent) => ({ agent })),
    { platform: 'linux' },
    { env: { CODEX_HOME: other } },
    { env: { Codex_Home: other } },
    { env: { CODEX_HOME: repoRoot, codex_home: other } },
    { env: { CODEX_HOME: '.codex' } },
    { env: { CODEX_HOME: 'Q:.codex' } },
    { env: {}, homedir: () => undefined },
    { env: {}, homedir: () => path.join(root, 'missing') },
    { env: {}, homedir: () => { throw new Error('home unavailable'); } },
    { repoRoot: path.join(root, 'missing') },
  ];
  for (const control of controls) {
    assert.equal(await codexHomeRootRefusal({ ...options, ...control, run }), null);
  }
  const backend = WINDOWS_SANDBOX[1];
  try {
    WINDOWS_SANDBOX[1] = 'windows.sandbox=unelevated';
    assert.equal(await codexHomeRootRefusal({ ...options, run }), null);
  } finally {
    WINDOWS_SANDBOX[1] = backend;
  }
  assert.equal(captures, 0);
});

test('the copied guard re-reads only its installed home release list from a foreign cwd', async (t) => {
  const image = await makeHomeImage(t);
  const { root, options } = fixture();
  const installedFile = path.join(image, RELEASE_FILE);
  const decoyHome = path.join(root, 'src', 'home');
  fs.mkdirSync(decoyHome, { recursive: true });
  const decoyFile = path.join(decoyHome, RELEASE_FILE);
  const runner = (name) => pathToFileURL(path.join(image, 'lib', 'runner', name)).href;
  const { codexHomeRootRefusal: installedGuard } = await import(runner('codex-home-root-guard.mjs'));
  const { lookupRelease: installedLookup } = await import(runner('codex-home-root-refusal-releases.mjs'));
  const { lookup, ...defaultReaderOptions } = options;
  const priorCwd = process.cwd();
  try {
    process.chdir(root);
    writeReleases(decoyFile);
    writeReleases(installedFile, WORKER_RELEASE);
    assert.ok((await installedGuard(defaultReaderOptions))?.text.includes(WORKER_RELEASE.versionLine));
    writeReleases(decoyFile, WORKER_RELEASE);
    writeReleases(installedFile);
    assert.equal(await installedGuard(defaultReaderOptions), null);
    fs.unlinkSync(installedFile);
    assert.equal(await installedGuard(defaultReaderOptions), null);
    fs.writeFileSync(installedFile, '{', 'utf8');
    assert.equal(await installedGuard(defaultReaderOptions), null);
    writeReleases(installedFile, WORKER_RELEASE, { versionLine: 'invalid' });
    assert.deepEqual(await installedLookup({ stdout: workerStdout }), { state: 'unreadable', reason: 'invalid-row' });
    assert.equal(await installedGuard(defaultReaderOptions), null);
  } finally {
    process.chdir(priorCwd);
  }
});
