/** Verifies that Doctor binds sandbox observation calls to a compatible installed home. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { loadHomeSandboxObservation } from '../../cli/home-sandbox-observation.mjs';
import { withTempTree } from '../temp-tree.mjs';

const protocol = 'export const SANDBOX_OBSERVATION_PROTOCOL = 1;';
const identity = 'export const sandboxSetupIdentity = () => "installed identity";';
const refresh = 'export const refreshSandboxSetup = () => "installed refresh";';

async function writeFixture(homeRoot, lines) {
  const runner = path.join(homeRoot, 'lib', 'runner');
  await fs.mkdir(runner, { recursive: true });
  await fs.writeFile(path.join(runner, 'sandbox-observation.mjs'), lines.join('\n'), 'utf8');
}

test('sandbox observation loader accepts protocol 1 and returns the installed exports', async () => {
  await withTempTree('home-sandbox-api-', async (homeRoot) => {
    await writeFixture(homeRoot, [protocol, identity, refresh]);
    const result = await loadHomeSandboxObservation('doctor', { homeRoot });
    assert.equal(result.root, homeRoot);
    assert.equal(result.sandboxObservation.sandboxSetupIdentity(), 'installed identity');
    assert.equal(result.sandboxObservation.refreshSandboxSetup(), 'installed refresh');
  });
});

for (const [lines, reason] of [
  [[protocol.replace('= 1', '= 2'), identity, refresh], 'SANDBOX_OBSERVATION_PROTOCOL must be 1'],
  [[protocol, refresh], 'sandboxSetupIdentity is not a function'],
  [[protocol, identity], 'refreshSandboxSetup is not a function'],
  [null, 'Cannot find module'],
]) {
  test(`sandbox observation loader names the installed home and update command for ${reason}`, async () => {
    await withTempTree('home-sandbox-api-invalid-', async (homeRoot) => {
      if (lines) await writeFixture(homeRoot, lines);
      const { error } = await loadHomeSandboxObservation('doctor', { homeRoot });
      assert.ok(error.startsWith(`llm-bridge doctor: cannot load the sandbox observation API in ${homeRoot}.`));
      assert.ok(error.includes(reason));
      assert.ok(error.endsWith('Run llm-bridge update.'));
    });
  });
}
