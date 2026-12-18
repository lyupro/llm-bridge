/** Pins the startup module budget on the real CLI entry point (OW-139 D1). */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import { makeHomeImage } from '../home-image.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const BIN = path.join(ROOT, 'bin', 'llm-bridge.mjs');
const RECORDER = new URL('./startup-load-recorder.mjs', import.meta.url).href;
const HOOK_MODULE = new URL('../../cli/hook.mjs', import.meta.url).href;
const STOP_MODULE = new URL('../../cli/stop.mjs', import.meta.url).href;

function packageFiles(files, root) {
  return files.map((file) => path.relative(root, file).split(path.sep).join('/'))
    .filter((relative) => relative && relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative));
}

function run(args, { home, input, failedURL } = {}) {
  const profile = makeAccountProfile();
  const homeRoot = home ?? profile;
  const record = path.join(profile, 'startup-loads.jsonl');
  const child = spawnSync(process.execPath, isolatedNodeArgs(profile, ['--import', RECORDER, BIN, ...args]), {
    encoding: 'utf8',
    windowsHide: true,
    input,
    env: {
      ...process.env,
      LLM_BRIDGE_HOME: homeRoot,
      LLM_BRIDGE_STARTUP_RECORD: record,
      LLM_BRIDGE_STARTUP_FAIL_URL: failedURL ?? '',
    },
  });
  assert.ifError(child.error);
  const files = readFileSync(record, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  const loaded = new Set([
    ...packageFiles(files, ROOT),
    ...(home ? packageFiles(files, home).map((file) => `home/${file}`) : []),
  ]);
  assert.ok(loaded.has('bin/llm-bridge.mjs'), 'The recorder must see the real CLI entry point');
  return { child, homeRoot, loaded };
}

function assertBudget(loaded, ceiling) {
  assert.ok(loaded.size <= ceiling, `Loaded ${loaded.size} files, ceiling ${ceiling}: ${[...loaded].sort().join(', ')}`);
}

function assertHookModules(loaded) {
  assert.ok(loaded.has('cli/hook.mjs'), 'The hook launcher must be loaded');
  for (const file of ['cli/install.mjs', 'cli/doctor.mjs', 'cli/manifest.mjs']) {
    assert.ok(!loaded.has(file), `Hook startup loaded ${file}`);
  }
}

test('global help only loads the CLI metadata', () => {
  const { child, loaded } = run(['--help']);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  assert.match(child.stdout, /^llm-bridge — Claude Code dispatchers for Codex/);
  // Measured 8 files for the bin and light metadata.
  assertBudget(loaded, 11);
});

test('the version path loads the manifest within its startup budget', () => {
  const { version } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const { child, loaded } = run(['--version']);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  assert.equal(child.stdout, `${version}\n`);
  assert.ok(loaded.has('cli/manifest.mjs'));
  // Measured 176 files with the manifest's current dependencies.
  assertBudget(loaded, 180);
});

test('hook --home loads the launcher within its startup budget', () => {
  const { child, homeRoot, loaded } = run(['hook', '--home']);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  assert.deepEqual(JSON.parse(child.stdout), { protocol: 1, dispatch: 'home', homeRoot });
  assertHookModules(loaded);
  // Measured 10 files with the launcher and brand-home resolver.
  assertBudget(loaded, 13);
});

test('a passing hook loads the guard from the copied home within its startup budget', async (t) => {
  const home = await makeHomeImage(t);
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'pwd' } });
  const { child, loaded } = run(['hook', 'prune-guard'], { home, input });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  assert.equal(child.stdout, '');
  assertHookModules(loaded);
  assert.ok(loaded.has('home/hooks/prune-guard.mjs'), 'The installed guard must run before the child exits');
  // Measured 16 files, including 6 from the copied home.
  assertBudget(loaded, 19);
});

test('a failed lazy import reaches the standard CLI error handler', () => {
  const { child, loaded } = run(['stop', 'any-run'], { failedURL: STOP_MODULE });
  assert.ok(loaded.has('cli/command-registry.mjs'), 'Dispatch must reach the registry before the import fails');
  assert.equal(child.status, 2, child.stderr);
  assert.equal(child.stdout, '');
  assert.equal(child.stderr, 'llm-bridge: injected command module load failure\n');
});

test('a hook launcher that fails to load exits 1, because exit 2 would refuse the host command', () => {
  for (const name of ['--home', 'prune-guard']) {
    const { child } = run(['hook', name], { failedURL: HOOK_MODULE, input: '{}' });
    assert.equal(child.status, 1, child.stderr);
    assert.equal(child.stdout, '');
    assert.equal(child.stderr, 'llm-bridge hook: launcher did not load: injected command module load failure. Run llm-bridge doctor.\n');
  }
});
