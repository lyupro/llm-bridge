/** Guards OW-098 D25's opt-in home setting and its isolation from Codex flags. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, disableFlags, readRunConfig } from '../src/home/lib/run-config.mjs';
import { makeTempTree } from './temp-tree.mjs';

function configFile(config) {
  const file = path.join(makeTempTree('settlement-marking-config-'), 'config.json');
  if (config !== undefined) fs.writeFileSync(file, JSON.stringify(config), 'utf8');
  return file;
}

function useTrueDefault(t) {
  // A true default exposes an explicit false that the reader discarded or the seed omitted.
  const original = DEFAULTS.settlementMarking;
  t.after(() => { DEFAULTS.settlementMarking = original; });
  DEFAULTS.settlementMarking = true;
}

test('a missing config file leaves settlement marking off', () => {
  assert.equal(readRunConfig(configFile()).settlementMarking, false);
});

test('an existing config without the key leaves settlement marking off', () => {
  assert.equal(readRunConfig(configFile({ hooks: true })).settlementMarking, false);
});

test('an explicit false keeps settlement marking off', (t) => {
  useTrueDefault(t);
  assert.equal(readRunConfig(configFile({ settlementMarking: false })).settlementMarking, false);
});

test('an explicit true opts in to settlement marking', () => {
  assert.equal(readRunConfig(configFile({ settlementMarking: true })).settlementMarking, true);
});

for (const value of ['true', 1, null, {}]) {
  const received = JSON.stringify(value);
  test(`settlement marking refuses ${received} and identifies the invalid setting`, () => {
    const file = configFile({ settlementMarking: value });
    assert.throws(() => readRunConfig(file), (error) => {
      assert.ok(error.message.includes(file));
      assert.match(error.message, /key “settlementMarking” must be true or false/);
      assert.ok(error.message.includes(`not ${received}.`));
      assert.match(error.message, /remove the key to keep marking off/i);
      return true;
    });
  });
}

test('the shipped home config explicitly seeds settlement marking off', (t) => {
  useTrueDefault(t);
  const file = fileURLToPath(new URL('../src/home/config.json', import.meta.url));
  assert.equal(readRunConfig(file).settlementMarking, false);
});

test('changing settlement marking leaves the Codex disable flags unchanged', () => {
  const off = configFile({ hooks: true, settlementMarking: false });
  const on = configFile({ hooks: true, settlementMarking: true });
  const offFlags = disableFlags(readRunConfig(off));
  assert.deepEqual(offFlags, ['--disable', 'plugins']);
  assert.deepEqual(disableFlags(readRunConfig(on)), offFlags);
});
