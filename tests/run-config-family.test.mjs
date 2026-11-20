/**
 * OW-094 D1 stores the choice to follow a family, so each launch can pick an exact model.
 * Ambiguous or malformed choices must stop at the config reader before a run can start.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { selectFamilyModel } from '../src/home/lib/codex-model-family.mjs';
import { readRunConfig } from '../src/home/lib/run-config.mjs';
import { makeTempTree } from './temp-tree.mjs';

function readBuildProfile(profile) {
  const file = path.join(makeTempTree('codex-family-cfg-'), 'config.json');
  fs.writeFileSync(file, JSON.stringify({ models: { build: profile } }), 'utf8');
  return readRunConfig(file).models.build;
}

test('a role can store a family alongside its effort and speed', () => {
  const profile = { family: 'sol', effort: 'high', speed: 'fast' };
  assert.deepEqual(readBuildProfile(profile), profile);
});

test('a role with no family never acquires one by default', () => {
  const profile = { model: 'pinned', effort: 'high' };
  assert.deepEqual(readBuildProfile(profile), profile);
});

test('a role cannot specify both an exact model and a family', () => {
  for (const model of ['pinned', '']) {
    assert.throws(
      () => readBuildProfile({ model, family: 'sol' }),
      (error) => error.message.endsWith(
        `key “models.build” has model ${JSON.stringify(model)} and family "sol". Please keep one of model or family.`,
      ),
    );
  }
});

test('config and selector both accept lowercase ASCII words', () => {
  for (const family of ['a', 'sol', 'newfamily']) {
    const row = { slug: `gpt-1-${family}`, hidden: false };
    assert.equal(selectFamilyModel([row], family).slug, row.slug);
    assert.equal(readBuildProfile({ family }).family, family);
  }
});

test('config refuses the same malformed family words as the selector', () => {
  for (const family of ['SOL', 'sol2', '', ' ', ' sol', 'sol ', 'sol\n', 'so l', 'sól', null, 3, []]) {
    assert.throws(() => selectFamilyModel([], family), { code: 'invalid-family' });
    assert.throws(
      () => readBuildProfile({ family }),
      (error) => error.message.endsWith(
        'key “models.build.family” must be a non-empty word of lowercase ASCII letters, ' +
          `not ${JSON.stringify(family)}`,
      ),
    );
  }
});
