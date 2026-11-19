/** Verifies run help prints the installed home's contract and refuses rather than falling back to package usage. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeHomeImage } from '../home-image.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const BIN = fileURLToPath(new URL('../../bin/llm-bridge.mjs', import.meta.url));
const contractPath = (home) => path.join(home, 'lib', 'runner', 'run-contract.mjs');

function run(args, home) {
  return spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, LLM_BRIDGE_HOME: home },
  });
}

test('both run help flags print exactly the installed contract', async (t) => {
  const home = await makeHomeImage(t);
  const { renderRunContract } = await import(pathToFileURL(contractPath(home)).href);
  const expected = `${renderRunContract()}\n`;
  for (const flag of ['--help', '-h']) {
    const result = run(['run', flag], home);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected);
    assert.equal(result.stderr, '');
  }
});

test('run help prints a replacement renderer from the installed home', async (t) => {
  const home = await makeHomeImage(t);
  await fs.writeFile(contractPath(home), "export function renderRunContract() { return 'HOME_CONTRACT'; }\n", 'utf8');
  const result = run(['run', '--help'], home);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'HOME_CONTRACT\n');
  assert.equal(result.stderr, '');
});

const brokenContracts = [
  ['is missing', null, 'lib/runner/run-contract.mjs is missing'],
  ['throws on import', "throw new Error('broken\\ncontract');\n", 'broken contract'],
  ['has an invalid export', 'export const renderRunContract = 0;\n', 'renderRunContract is not a function'],
];

for (const [condition, source, reason] of brokenContracts) {
  test(`run help requests an update when the installed contract ${condition}`, async (t) => {
    const home = await makeHomeImage(t);
    const contract = contractPath(home);
    if (source === null) await fs.unlink(contract);
    else await fs.writeFile(contract, source, 'utf8');
    const result = run(['run', '--help'], home);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, `llm-bridge run: cannot load the run contract in ${home}. ${reason}. Run llm-bridge update.\n`);
  });
}

test('an empty home fails run help and leaves registry help available', (t) => {
  const home = makeTempTree('empty-home-');
  t.after(() => removeTempTree(home));
  const missing = run(['run', '--help'], home);
  assert.equal(missing.status, 1, missing.stderr);
  assert.equal(missing.stdout, '');
  assert.equal(missing.stderr, `llm-bridge run: llm-bridge is not installed in ${home}. Run llm-bridge install.\n`);

  const model = run(['model', '-h'], home);
  assert.equal(model.status, 0, model.stderr);
  assert.match(model.stdout, /^Usage:\n  llm-bridge model\n\nShow, set or list the models delegated roles run on\n/);
  assert.equal(model.stderr, '');

  const top = run(['--help'], home);
  assert.equal(top.status, 0, top.stderr);
  assert.match(top.stdout, /^  llm-bridge run <runner options> --task-file <path>$/m);
  assert.match(top.stdout, /^  run +Start or attach to a delegated Codex run$/m);
  assert.equal(top.stderr, '');
});
