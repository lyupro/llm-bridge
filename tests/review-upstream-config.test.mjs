import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateRunConfig } from '../src/home/lib/config-validate.mjs';
import { readRunConfig } from '../src/home/lib/run-config.mjs';

const file = 'config.json';
const upstream = 'https://chatgpt.com/backend-api/codex';
const seedFile = fileURLToPath(new URL('../src/home/config.json', import.meta.url));

test('accepts the Plan_85 D50 upstream unchanged', () => {
  assert.equal(validateRunConfig(file, { reviewUpstream: upstream }).reviewUpstream, upstream);
});

test('removes exactly one trailing slash from the upstream path', () => {
  assert.equal(validateRunConfig(file, { reviewUpstream: upstream + '/' }).reviewUpstream, upstream);
  assert.equal(validateRunConfig(file, { reviewUpstream: upstream + '//' }).reviewUpstream, upstream + '/');
});

for (const [label, value] of [
  ['HTTP', 'http://chatgpt.com/backend-api/codex'],
  ['missing hostname', 'https://'],
  ['credentials', 'https://user:pass@chatgpt.com/backend-api/codex'],
  ['query', upstream + '?x=1'],
  ['empty query', upstream + '?'],
  ['fragment', upstream + '#f'],
  ['empty fragment', upstream + '#'],
  ['non-string', 42],
  ['empty string', ''],
  ['unparsable string', 'not a URL'],
]) {
  test(`rejects reviewUpstream with ${label}`, () => {
    assert.throws(() => validateRunConfig(file, { reviewUpstream: value }), {
      message: `${file}: key “reviewUpstream” must be an https URL without credentials, query or fragment, ` +
        `not ${JSON.stringify(value)}`,
    });
  });
}

test('a configuration from before Plan_85 D50 keeps an absent upstream', () => {
  assert.equal(Object.hasOwn(validateRunConfig(file, { hooks: false }), 'reviewUpstream'), false);
});

test('an unknown key next to reviewUpstream still fails validation', () => {
  assert.throws(() => validateRunConfig(file, { reviewUpstream: upstream, reviewUpstreams: upstream }), {
    message: /^config\.json: unknown key “reviewUpstreams”\. Only .+ are allowed$/,
  });
});

test('the shipped seed validates and the config reader passes it through', () => {
  const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
  assert.equal(seed.reviewUpstream, upstream);
  assert.equal(validateRunConfig(seedFile, seed).reviewUpstream, upstream);
  assert.equal(readRunConfig(seedFile).reviewUpstream, upstream);
});
