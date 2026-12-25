/** Pins the startup module budget on the real CLI entry point (OW-139 D1). */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { makeHomeImage } from '../home-image.mjs';
import { assertBudget, recordStartup } from './startup-load-recorder.mjs';

const HOOK_MODULE = new URL('../../cli/hook.mjs', import.meta.url).href;
const STOP_MODULE = new URL('../../cli/stop.mjs', import.meta.url).href;

function assertHookModules(loaded) {
  assert.ok(loaded.has('cli/hook.mjs'), 'The hook launcher must be loaded');
  for (const file of ['cli/install.mjs', 'cli/doctor.mjs', 'cli/manifest.mjs']) {
    assert.ok(!loaded.has(file), `Hook startup loaded ${file}`);
  }
}

test('global help only loads the CLI metadata', async () => {
  const { child, loaded } = await recordStartup(['--help']);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  assert.match(child.stdout, /^llm-bridge — Claude Code dispatchers for Codex/);
  // Measured 8 files for the bin and light metadata.
  assertBudget(loaded, 11);
});

test('the version path loads the manifest within its startup budget', async () => {
  const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const { child, loaded } = await recordStartup(['--version']);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  assert.equal(child.stdout, `${version}\n`);
  assert.ok(loaded.has('cli/manifest.mjs'));
  assert.ok(!loaded.has('src/home/lib/write-meta.mjs'), 'Version startup must stay out of run metadata');
  // Measured 48 files with the manifest using the lightweight repository path helpers.
  assertBudget(loaded, 52);
});

test('hook --home loads the launcher within its startup budget', async () => {
  const { child, homeRoot, loaded } = await recordStartup(['hook', '--home']);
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
  const { child, loaded } = await recordStartup(['hook', 'prune-guard'], { home, input });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  assert.equal(child.stdout, '');
  assertHookModules(loaded);
  assert.ok(loaded.has('home/hooks/prune-guard.mjs'), 'The installed guard must run before the child exits');
  // Measured 16 files, including 6 from the copied home.
  assertBudget(loaded, 19);
});

test('a failed lazy import reaches the standard CLI error handler', async () => {
  const { child, loaded } = await recordStartup(['stop', 'any-run'], { failedURL: STOP_MODULE });
  assert.ok(loaded.has('cli/command-registry.mjs'), 'Dispatch must reach the registry before the import fails');
  assert.equal(child.status, 2, child.stderr);
  assert.equal(child.stdout, '');
  assert.equal(child.stderr, 'llm-bridge: injected command module load failure\n');
});

test('report essence stays within its read-only startup budget', async () => {
  const { child, loaded } = await recordStartup(['report', 'essence', 'relative']);
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /Pass the full path to the run folder/);
  assert.ok(loaded.has('cli/report-essence.mjs'));
  for (const file of [
    'cli/report-export.mjs', 'cli/report-reconstruct.mjs', 'cli/report-destination.mjs',
    'cli/run-lookup.mjs', 'src/home/lib/meta/report-publication.mjs', 'src/home/lib/meta/verdict.mjs',
  ]) {
    assert.ok(!loaded.has(file), `Essence startup loaded ${file}`);
  }
  assertBudget(loaded, 22);
});

test('a hook launcher that fails to load exits 1, because exit 2 would refuse the host command', async () => {
  for (const name of ['--home', 'prune-guard']) {
    const { child } = await recordStartup(['hook', name], { failedURL: HOOK_MODULE, input: '{}' });
    assert.equal(child.status, 1, child.stderr);
    assert.equal(child.stdout, '');
    assert.equal(child.stderr, 'llm-bridge hook: launcher did not load: injected command module load failure. Run llm-bridge doctor.\n');
  }
});
