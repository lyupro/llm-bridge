/**
 * The one resolver of the host-side home: where it points, and whether it says so honestly.
 *
 * Both halves matter. The path, because a runtime that built it from its own module directory read
 * the package seed for three releases while the operator edited the home copy. The provenance,
 * because the same output has to distinguish an overridden home from the default one — an operator
 * looking at a printed path could not otherwise tell which of two files named config.json was read.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brandStateDir, resolveBrandHome, resolveOccupancyRoot } from '../src/home/lib/brand-home.mjs';
import { ENV_KEYS, HOME_DIR_NAME } from '../src/home/lib/package-identity.mjs';
import { makeTempTree } from './temp-tree.mjs';

async function importOriginalResolver() {
  // The preload added after the 2026-12-16 doctor leak injects userHomedir. Resolve this one
  // import directly so the original resolver exercises the OS account lookup instead.
  const resolverURL = new URL('../src/home/lib/brand-home.mjs', import.meta.url).href;
  const originalImport = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === resolverURL && context.parentURL === import.meta.url) {
        return { url: resolverURL, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  return import(resolverURL).finally(() => originalImport.deregister());
}

test('brandStateDir is the shared state path resolver', () => {
  const root = path.join(os.tmpdir(), 'brand-state-dir');
  assert.equal(brandStateDir(root), resolveBrandHome({ env: { LLM_BRIDGE_HOME: root } }).stateDir);
});

test('the account root is lazy and ignores LLM_BRIDGE_HOME', async (t) => {
  const profile = makeTempTree('account-state-profile-');
  const userInfo = t.mock.method(os, 'userInfo', () => ({ homedir: profile }));
  const { resolveAccountStateDir, resolveSandboxSetupRoot } = await importOriginalResolver();
  const override = path.join(profile, 'relocated');
  const expected = path.join(profile, '.lyupro', '.llm-bridge', 'state', 'sandbox-setup');
  const saved = process.env[ENV_KEYS.home];
  t.after(() => {
    if (saved === undefined) delete process.env[ENV_KEYS.home];
    else process.env[ENV_KEYS.home] = saved;
  });
  delete process.env[ENV_KEYS.home];
  assert.equal(resolveSandboxSetupRoot(), expected);
  process.env[ENV_KEYS.home] = override;
  assert.equal(resolveBrandHome().root, override);
  assert.equal(resolveSandboxSetupRoot(), expected);

  const injected = path.join(profile, 'injected');
  const state = path.join(injected, '.lyupro', '.llm-bridge', 'state');
  assert.equal(resolveSandboxSetupRoot({ userHomedir: injected }), path.join(state, 'sandbox-setup'));
  assert.equal(resolveAccountStateDir('other', { userHomedir: injected }), path.join(state, 'other'));
  assert.equal(userInfo.mock.callCount(), 2);
  assert.equal(fs.existsSync(expected), false);
});

test('brand home reports whether its root came from the environment or the default', () => {
  const homedir = path.join(os.tmpdir(), 'bridge-resolver-home');
  const fallback = resolveBrandHome({ homedir, env: {} });
  assert.deepEqual(fallback, {
    root: path.join(homedir, '.lyupro', '.llm-bridge'),
    source: 'default',
    stateDir: path.join(homedir, '.lyupro', '.llm-bridge', 'state'),
    configPath: path.join(homedir, '.lyupro', '.llm-bridge', 'config.json'),
    conventionsPath: path.join(homedir, '.lyupro', '.llm-bridge', 'conventions.md'),
  });

  const override = path.join(os.tmpdir(), 'bridge-resolver-override');
  const configured = resolveBrandHome({ homedir, env: { LLM_BRIDGE_HOME: override } });
  assert.equal(configured.root, override);
  assert.equal(configured.source, 'LLM_BRIDGE_HOME');
  assert.equal(configured.stateDir, path.join(override, 'state'));
  assert.equal(configured.configPath, path.join(override, 'config.json'));
  assert.equal(configured.conventionsPath, path.join(override, 'conventions.md'));
});

test('brand home accepts only the exact environment key named by package identity', () => {
  const homedir = path.join(os.tmpdir(), 'bridge-identity-home');
  const override = path.join(os.tmpdir(), 'bridge-identity-override');
  const ignored = path.join(os.tmpdir(), 'bridge-identity-ignored');
  const fallback = resolveBrandHome({ homedir, env: {} });
  for (const key of [ENV_KEYS.home.toLowerCase(), 'CODEX_BRIDGE_HOME']) {
    assert.deepEqual(resolveBrandHome({ homedir, env: { [key]: ignored } }), fallback);
    const configured = resolveBrandHome({
      homedir, env: { [key]: ignored, [ENV_KEYS.home]: override },
    });
    assert.equal(configured.root, override);
    assert.equal(configured.source, ENV_KEYS.home);
  }
});

test('occupancy root resolves under an injected user home', () => {
  const userHomedir = path.join(os.tmpdir(), 'bridge-occupancy-home');
  assert.equal(
    resolveOccupancyRoot({ userHomedir }),
    path.resolve(userHomedir, '.lyupro', HOME_DIR_NAME, 'state', 'occupancy'),
  );
});

test('occupancy root ignores the brand home override, HOME and USERPROFILE', async () => {
  const original = await importOriginalResolver();
  const override = path.join(os.tmpdir(), 'bridge-occupancy-override');
  const temporaryHome = path.join(os.tmpdir(), 'bridge-occupancy-env-home');
  const keys = [ENV_KEYS.home, 'HOME', 'USERPROFILE'];
  const previous = keys.map((key) => process.env[key]);

  try {
    process.env[ENV_KEYS.home] = override;
    process.env.HOME = temporaryHome;
    process.env.USERPROFILE = temporaryHome;

    const root = original.resolveOccupancyRoot();
    const { stateDir } = resolveBrandHome();
    assert.equal(root, path.resolve(os.userInfo().homedir, '.lyupro', HOME_DIR_NAME, 'state', 'occupancy'));
    assert.equal(stateDir, path.join(override, 'state'));
    assert.notEqual(root, stateDir);
  } finally {
    for (const [index, key] of keys.entries()) {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    }
  }
});

test('occupancy root defaults to the account home', async () => {
  const original = await importOriginalResolver();
  assert.equal(original.resolveOccupancyRoot(), resolveOccupancyRoot({ userHomedir: os.userInfo().homedir }));
});

function filesUnder(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(file) : entry.isFile() ? [file] : [];
  });
}

test('brand state paths are built only by brand-home.mjs', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const statePath = /path\.join\s*\([^)]*(?:\broot\b|\bBRAND_HOME\b)[^)]*,\s*(['"])state\1\s*\)/;
  const offenders = ['src', 'cli'].flatMap((directory) => filesUnder(path.join(root, directory)))
    .filter((file) => path.relative(root, file).replaceAll(path.sep, '/') !== 'src/home/lib/brand-home.mjs')
    .filter((file) => statePath.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(root, file).replaceAll(path.sep, '/'));
  assert.deepEqual(offenders, [], `Only brand-home.mjs may join a brand root with 'state': ${offenders.join(', ')}`);
});

/**
 * The seeded conventions travel with the config: `runner/conventions.mjs` derives the host-wide
 * conventions.md from the same directory, so a resolver that got the config right and the
 * conventions wrong would move the defect one file sideways rather than fix it.
 */
test('the seeded files resolve inside the same home', () => {
  const home = path.join(os.tmpdir(), 'bridge-resolver-pair');
  const resolved = resolveBrandHome({ env: { LLM_BRIDGE_HOME: home } });
  assert.equal(path.dirname(resolved.configPath), resolved.root);
  assert.equal(path.dirname(resolved.conventionsPath), resolved.root);
});
