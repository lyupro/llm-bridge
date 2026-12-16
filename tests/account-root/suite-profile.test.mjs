/** Proves that package code called inside a test file cannot reach the operator's account folders (OW-134 i5). */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { resolveAccountStateDir, resolveSandboxSetupRoot } from '../../src/home/lib/brand-home.mjs';
import { isolatedNodeArgs, makeAccountProfile } from './launch.mjs';

const resolver = new URL('../../src/home/lib/brand-home.mjs', import.meta.url);
const accountState = (home) => path.join(home, '.lyupro', '.llm-bridge', 'state');

function strictlyInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

test('in-process account resolution uses the suite profile', () => {
  // On 2026-12-16 an in-process doctor test reached the real account state without a child launch.
  const suiteRoot = realpathSync.native(process.env.LLM_BRIDGE_TEST_TMP);
  // Windows keeps TEMP inside the home folder, so only the real brand folder is off limits.
  const realBrand = path.join(os.userInfo().homedir, '.lyupro');
  for (const folder of [resolveSandboxSetupRoot(), resolveAccountStateDir('x')]) {
    assert.ok(strictlyInside(suiteRoot, folder), `${folder} must be inside ${suiteRoot}`);
    assert.ok(!strictlyInside(realBrand, folder), `${folder} must be outside ${realBrand}`);
  }
});

test('an explicit userHomedir wins over the suite profile', () => {
  const override = makeAccountProfile();
  assert.equal(resolveSandboxSetupRoot({ userHomedir: override }), path.join(accountState(override), 'sandbox-setup'));
  assert.equal(resolveAccountStateDir('x', { userHomedir: override }), path.join(accountState(override), 'x'));
});

test('a child launched from a preloaded test file uses its own profile', () => {
  const profile = makeAccountProfile();
  const source = `
    import { resolveAccountStateDir, resolveSandboxSetupRoot } from ${JSON.stringify(resolver.href)};
    console.log(JSON.stringify([resolveSandboxSetupRoot(), resolveAccountStateDir('x')]));
  `;
  const result = spawnSync(process.execPath, isolatedNodeArgs(profile, ['--input-type=module', '-e', source]), {
    encoding: 'utf8', windowsHide: true, timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [
    path.join(accountState(profile), 'sandbox-setup'),
    path.join(accountState(profile), 'x'),
  ]);
  assert.notEqual(resolveSandboxSetupRoot(), path.join(accountState(profile), 'sandbox-setup'));
});
