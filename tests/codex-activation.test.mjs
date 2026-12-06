import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readCodexActivation } from '../src/home/lib/codex-activation.mjs';
import { homeArtifact } from '../src/home/lib/home-registry.mjs';
import { withTempTree } from './temp-tree.mjs';

const recordPath = (brandRoot) => path.join(brandRoot, homeArtifact('install-record').primary[0]);
const activationFields = {
  wrapperPath: 'z:/Bridge/Bin/llm-bridge.cmd',
  packageEntryPath: '/opt/Bridge Tools/llm-bridge.mjs',
  packageEntrySha256: '0123456789abcdef'.repeat(4),
};
const section = { version: 1, ...activationFields };

async function expectRecord(raw, expected) {
  await withTempTree('codex-activation-', async (brandRoot) => {
    const file = recordPath(brandRoot);
    fs.writeFileSync(file, raw, 'utf8');
    const result = readCodexActivation({ brandRoot });
    assert.deepEqual(result, expected);
    assert.ok(Object.isFrozen(result));
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
    assert.deepEqual(fs.readdirSync(brandRoot), [path.basename(file)]);
  });
}

test('a missing record is absent and stays missing', async () => {
  await withTempTree('codex-activation-', async (brandRoot) => {
    const result = readCodexActivation({ brandRoot });
    assert.deepEqual(result, { state: 'absent' });
    assert.ok(Object.isFrozen(result));
    assert.deepEqual(fs.readdirSync(brandRoot), []);
  });
});

test('a format-2 record without the section is absent', async () => {
  await expectRecord(JSON.stringify({ format: 2, owners: {}, image: {} }), { state: 'absent' });
});

test('a format-1 record is invalid even with a valid section', async () => {
  await expectRecord(JSON.stringify({ format: 1, codexActivation: section }), {
    state: 'invalid', reason: 'not-format-2',
  });
});

test('invalid JSON makes the record unreadable', async () => {
  await expectRecord('{invalid', { state: 'invalid', reason: 'unreadable' });
});

test('a record read error makes the record unreadable', async () => {
  await withTempTree('codex-activation-', async (brandRoot) => {
    const file = recordPath(brandRoot);
    fs.mkdirSync(file);
    const result = readCodexActivation({ brandRoot });
    assert.deepEqual(result, { state: 'invalid', reason: 'unreadable' });
    assert.ok(Object.isFrozen(result));
    assert.ok(fs.statSync(file).isDirectory());
  });
});

test('staged activation preserves the stored wrapper spelling', async () => {
  await expectRecord(JSON.stringify({ format: 2, codexActivation: section }), {
    state: 'staged', ...activationFields,
  });
});

test('active activation accepts both Windows entry path spellings and generation length limits', async () => {
  for (const [packageEntryPath, activationGeneration] of [
    ['C:\\Bridge Tools\\llm-bridge.mjs', 'A'],
    ['C:/Bridge Tools/llm-bridge.mjs', 'Ab_-.012'.repeat(16)],
  ]) {
    const fields = { ...activationFields, packageEntryPath, activationGeneration };
    await expectRecord(JSON.stringify({ format: 2, codexActivation: { version: 1, ...fields } }), {
      state: 'active', ...fields,
    });
  }
});

for (const [name, codexActivation, reason] of [
  ['null section', null, 'invalid-section'],
  ['array section', [], 'invalid-section'],
  ['string section', 'staged', 'invalid-section'],
  ['unsupported version', { ...section, version: 2 }, 'invalid-version'],
  ['string version', { ...section, version: '1' }, 'invalid-version'],
  ['missing version', { ...section, version: undefined }, 'invalid-version'],
  ['unknown key', { ...section, extra: true }, 'unknown-key'],
  ['missing wrapper path', { ...section, wrapperPath: undefined }, 'invalid-wrapper-path'],
  ['wrapper path with a space', { ...section, wrapperPath: '/Bridge Tools/llm-bridge' }, 'invalid-wrapper-path'],
  ['wrapper path with backslashes', { ...section, wrapperPath: 'C:\\Bridge\\llm-bridge.cmd' }, 'invalid-wrapper-path'],
  ['relative entry path', { ...section, packageEntryPath: 'bin/llm-bridge.mjs' }, 'invalid-package-entry-path'],
  ['drive-relative entry path', { ...section, packageEntryPath: 'C:llm-bridge.mjs' }, 'invalid-package-entry-path'],
  ['empty entry path', { ...section, packageEntryPath: '' }, 'invalid-package-entry-path'],
  ['non-string entry path', { ...section, packageEntryPath: 2 }, 'invalid-package-entry-path'],
  ['missing entry path', { ...section, packageEntryPath: undefined }, 'invalid-package-entry-path'],
  ['uppercase hash', { ...section, packageEntrySha256: 'A'.repeat(64) }, 'invalid-package-entry-sha256'],
  ['short hash', { ...section, packageEntrySha256: 'a'.repeat(63) }, 'invalid-package-entry-sha256'],
  ['hash with trailing newline', { ...section, packageEntrySha256: 'a'.repeat(64) + '\n' }, 'invalid-package-entry-sha256'],
  ['missing hash', { ...section, packageEntrySha256: undefined }, 'invalid-package-entry-sha256'],
  ['null generation', { ...section, activationGeneration: null }, 'invalid-activation-generation'],
  ['empty generation', { ...section, activationGeneration: '' }, 'invalid-activation-generation'],
  ['numeric generation', { ...section, activationGeneration: 1 }, 'invalid-activation-generation'],
  ['generation with trailing newline', { ...section, activationGeneration: 'gen\n' }, 'invalid-activation-generation'],
  ['generation with a space', { ...section, activationGeneration: 'gen 1' }, 'invalid-activation-generation'],
  ['generation over 128 characters', { ...section, activationGeneration: 'a'.repeat(129) }, 'invalid-activation-generation'],
]) {
  test(name + ' makes activation invalid', async () => {
    await expectRecord(JSON.stringify({ format: 2, codexActivation }), { state: 'invalid', reason });
  });
}

test('the installed reader imports nothing from cli/', () => {
  const source = fs.readFileSync(new URL('../src/home/lib/codex-activation.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\b(?:from\s+|import\s*\(?\s*)['"][^'"]*\bcli\//);
});
