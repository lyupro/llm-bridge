/** Verifies that doctor loads the installed home responsible for sandbox checks under OW-134 D5. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { loadHomeSandboxSetup } from '../../cli/home-sandbox-setup.mjs';
import { withTempTree } from '../temp-tree.mjs';

const protocol = 'export const SANDBOX_SETUP_PROTOCOL = 1;';
const refresh = 'export const refreshSandboxSetup = () => "installed refresh";';

async function writeFixture(homeRoot, lines) {
  const runner = path.join(homeRoot, 'lib', 'runner');
  await fs.mkdir(runner, { recursive: true });
  await fs.writeFile(path.join(runner, 'sandbox-setup-transaction.mjs'), lines.join('\n'), 'utf8');
}

test('sandbox setup loader accepts protocol 1 and returns the installed refresh without an identity export', async () => {
  await withTempTree('home-sandbox-api-', async (homeRoot) => {
    await writeFixture(homeRoot, [protocol, refresh]);
    const result = await loadHomeSandboxSetup('doctor', { homeRoot });
    assert.equal(result.root, homeRoot);
    assert.equal(result.sandboxSetup.refreshSandboxSetup(), 'installed refresh');
  });
});

for (const [label, lines, reason] of [
  ['different protocol', [protocol.replace('= 1', '= 2'), refresh], 'SANDBOX_SETUP_PROTOCOL must be 1'],
  ['missing protocol', [refresh], 'SANDBOX_SETUP_PROTOCOL must be 1'],
  ['missing refresh', [protocol], 'refreshSandboxSetup is not a function'],
  ['missing module', null, 'Cannot find module'],
]) {
  test(`sandbox setup loader names the installed home and update command for a ${label}`, async () => {
    await withTempTree('home-sandbox-api-invalid-', async (homeRoot) => {
      if (lines) await writeFixture(homeRoot, lines);
      const { error } = await loadHomeSandboxSetup('doctor', { homeRoot });
      assert.ok(error.startsWith(`llm-bridge doctor: cannot load the sandbox setup API in ${homeRoot}.`));
      assert.ok(error.includes(reason));
      assert.ok(error.endsWith('Run llm-bridge update.'));
    });
  });
}
