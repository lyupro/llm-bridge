import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { loadHomeRetention } from '../../cli/home-retention.mjs';
import * as packageRetention from '../../src/home/lib/retention.mjs';
import { makeHomeImage } from '../home-image.mjs';

test('loads retention rules from the installed home image', async (t) => {
  const home = await makeHomeImage(t);
  const { retention, root } = await loadHomeRetention('prune', { homeRoot: home });

  assert.equal(root, home);
  assert.deepEqual(retention.TRANSPORT_FILES, packageRetention.TRANSPORT_FILES);
  assert.notEqual(retention.TRANSPORT_FILES, packageRetention.TRANSPORT_FILES);
  assert.equal(typeof retention.runIsOlderThan, 'function');
  assert.notEqual(retention.runIsOlderThan, packageRetention.runIsOlderThan);
  assert.equal(typeof retention.settlementCleanupProtection, 'function');
  const installedProtection = await import(pathToFileURL(path.join(home, 'lib', 'meta', 'settlement-protection.mjs')).href);
  assert.equal(retention.settlementCleanupProtection, installedProtection.settlementCleanupProtection);
});

const brokenRules = [
  ['are missing', null, /Cannot find module .*retention\.mjs/],
  ['have an empty transport list', `export const TRANSPORT_FILES = [];
    export function runIsOlderThan() {}`, /^TRANSPORT_FILES must be a non-empty array of strings$/],
  ['have a non-string transport entry', `export const TRANSPORT_FILES = [1];
    export function runIsOlderThan() {}`, /^TRANSPORT_FILES must be a non-empty array of strings$/],
  ['have no age rule', "export const TRANSPORT_FILES = ['events.jsonl'];", /^runIsOlderThan is not a function$/],
  ['have no settlement protection rule', `export const TRANSPORT_FILES = ['events.jsonl'];
    export function runIsOlderThan() {}`, /^settlementCleanupProtection is not a function$/],
];

for (const [condition, source, expectedReason] of brokenRules) {
  test(`loading requires an update when the installed retention rules ${condition}`, async (t) => {
    const home = await makeHomeImage(t);
    const entry = path.join(home, 'lib', 'retention.mjs');
    if (source === null) await fs.unlink(entry);
    else await fs.writeFile(entry, source, 'utf8');

    const result = await loadHomeRetention('prune', { homeRoot: home });
    const prefix = `llm-bridge prune: cannot load the retention rules in ${home}. `;
    const suffix = '. Run llm-bridge update.';
    assert.deepEqual(Object.keys(result), ['error']);
    assert.ok(result.error.startsWith(prefix), result.error);
    assert.ok(result.error.endsWith(suffix), result.error);
    assert.doesNotMatch(result.error, /[\r\n\u2028\u2029]/);
    assert.match(result.error.slice(prefix.length, -suffix.length), expectedReason);
  });
}
