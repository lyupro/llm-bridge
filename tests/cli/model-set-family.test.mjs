/** OW-094 B4b validates and previews the current candidate before saving a family. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { model } from '../../cli/model.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const exact = 'gpt-6.2-sol';
const newer = 'gpt-6.10-sol';
const tier = { id: 'fast', description: 'Faster response' };

function row(slug, overrides = {}) {
  return { slug, hidden: false, supportedReasoningLevels: ['high'], serviceTiers: [tier], ...overrides };
}

function fixture(t, build) {
  const root = makeTempTree('model-set-family-');
  t.after(() => removeTempTree(root));
  const configPath = path.join(root, 'config.json');
  const models = { build, scout: { model: 'scout-pin' } };
  const source = JSON.stringify({ models });
  fs.writeFileSync(configPath, source, 'utf8');
  return { configPath, source, models };
}

function savedModels(configPath) {
  return JSON.parse(fs.readFileSync(configPath, 'utf8')).models;
}

function set(args, options) {
  return model(['set', 'build', ...args], options);
}

test('a positional exact slug wins over a family word even when the slug is hidden', async (t) => {
  for (const hidden of [false, true]) {
    const data = fixture(t, { model: exact, effort: 'high' });
    const result = await set(['sol'], { ...data, catalogue: [row(exact), row('sol', { hidden })] });
    assert.equal(result.exitCode, 0, result.output);
    assert.equal(result.output.includes('hidden in the Codex catalogue'), hidden);
    assert.match(result.output, /-> sol at high effort/);
    assert.doesNotMatch(result.output, /current candidate/);
    assert.deepEqual(savedModels(data.configPath), { ...data.models, build: { model: 'sol', effort: 'high' } });
  }
});

test('a positional family previews the newest listed candidate and preserves supported pins', async (t) => {
  const data = fixture(t, { model: exact, effort: 'high', speed: tier.id });
  const result = await set(['sol'], {
    ...data, catalogue: [row(exact), row(newer), row('gpt-7-sol', { hidden: true })],
  });
  assert.equal(result.exitCode, 0, result.output);
  assert.ok(result.output.includes(
    `build: ${exact} at high effort on fast tier -> family sol (current candidate ${newer}) at high effort on fast tier\n`,
  ), result.output);
  assert.match(result.output, /The candidate is re-resolved on each fresh launch\./);
  assert.deepEqual(savedModels(data.configPath), {
    ...data.models, build: { family: 'sol', effort: 'high', speed: tier.id },
  });
});

test('--family forces family selection even when the catalogue has an exact match', async (t) => {
  const data = fixture(t, { model: exact });
  const result = await set(['--family', 'sol', '--effort', 'high'], {
    ...data, catalogue: [row(exact), row('sol', { supportedReasoningLevels: [] })],
  });
  assert.equal(result.exitCode, 0, result.output);
  assert.ok(result.output.includes(`family sol (current candidate ${exact}) at high effort`), result.output);
  assert.deepEqual(savedModels(data.configPath), { ...data.models, build: { family: 'sol', effort: 'high' } });
});

test('--model keeps exact semantics for a family word when there is no matching slug', async (t) => {
  const data = fixture(t, { model: exact });
  const result = await set(['--model', 'sol'], { ...data, catalogue: [row(exact)] });
  assert.equal(result.exitCode, 2);
  assert.equal(result.output, `llm-bridge model: unknown model "sol". Available models: ${exact}. Nothing written.`);
  assert.equal(fs.readFileSync(data.configPath, 'utf8'), data.source);
});

test('--model and --family are mutually exclusive before catalogue access', async (t) => {
  const data = fixture(t, { model: exact });
  let fetches = 0;
  for (const args of [['--model', exact, '--family', 'sol'], ['--family', 'sol', '--model', exact]]) {
    const result = await set(args, { ...data, fetchCatalogue: () => { fetches += 1; } });
    assert.equal(result.exitCode, 2);
    assert.match(result.output, /--family cannot be combined .* --model/);
  }
  assert.equal(fetches, 0);
  assert.equal(fs.readFileSync(data.configPath, 'utf8'), data.source);
});

for (const [label, args, catalogue, reason] of [
  ['no listed member', ['sol'], [row(exact, { hidden: true })],
    `No listed Codex model in family sol. Hidden members: ${exact}.`],
  ['ambiguous version', ['sol'], [row(exact), row('gpt-6.2.0-sol')],
    `Ambiguous newest version in Codex model family sol: ${exact}, gpt-6.2.0-sol.`],
  ['invalid family', ['--family', 'SOL'], [row(exact)],
    'Codex model family must contain only lowercase ASCII letters.'],
]) {
  test(`family selector refusal for ${label} leaves the config byte-identical`, async (t) => {
    const data = fixture(t, { model: exact });
    const result = await set(args, { ...data, catalogue });
    assert.equal(result.exitCode, 2);
    assert.equal(result.output, `llm-bridge model: ${reason} Nothing written.`);
    assert.equal(fs.readFileSync(data.configPath, 'utf8'), data.source);
  });
}

test('both explicit and retained effort are validated against the newest candidate', async (t) => {
  const data = fixture(t, { model: exact, effort: 'high' });
  const catalogue = [row(exact), row(newer, { supportedReasoningLevels: ['low'] })];
  for (const [args, origin] of [[['sol', 'high'], 'effort'], [['sol'], 'existing effort']]) {
    const result = await set(args, { ...data, catalogue });
    assert.equal(result.exitCode, 2);
    assert.equal(result.output, `llm-bridge model: ${origin} "high" is not supported by model "${newer}". `
      + 'Supported depths: low. Supply a supported effort explicitly. Nothing written.');
    assert.equal(fs.readFileSync(data.configPath, 'utf8'), data.source);
  }
});

test('an incompatible retained speed pin refuses the family without choosing an older model', async (t) => {
  const data = fixture(t, { model: exact, speed: tier.id });
  const result = await set(['sol'], { ...data, catalogue: [row(exact), row(newer, { serviceTiers: [] })] });
  assert.equal(result.exitCode, 2);
  assert.equal(result.output, `llm-bridge model: existing speed "fast" is not supported by model "${newer}". `
    + 'That model offers no accelerated tier at all. Remove the pin with model speed build unset first. Nothing written.');
  assert.equal(fs.readFileSync(data.configPath, 'utf8'), data.source);
});

test('setting an exact model replaces the family and describes the old profile by family', async (t) => {
  const data = fixture(t, { family: 'sol', effort: 'high' });
  const result = await set([exact], { ...data, catalogue: [row(exact)] });
  assert.equal(result.exitCode, 0, result.output);
  assert.ok(result.output.includes(`build: family sol at high effort -> ${exact} at high effort\n`), result.output);
  assert.deepEqual(savedModels(data.configPath), { ...data.models, build: { model: exact, effort: 'high' } });
});

test('an effort-only edit retains and validates the configured family', async (t) => {
  const data = fixture(t, { family: 'sol', effort: 'low', speed: tier.id });
  const result = await set(['--effort', 'high'], { ...data, catalogue: [row(exact)] });
  assert.equal(result.exitCode, 0, result.output);
  assert.deepEqual(savedModels(data.configPath), {
    ...data.models, build: { family: 'sol', effort: 'high', speed: tier.id },
  });
});

for (const { label, changes, concurrentProfile, expectedCode, expectedText } of [
  {
    label: 'family target changed',
    changes: ['--effort', 'high'],
    concurrentProfile: { family: 'luna', effort: 'high' },
    expectedCode: 1,
    expectedText: 'cannot set profile: The profile changed while the catalogue was being read; nothing was written. Run the command again.',
  },
  {
    label: 'family replaced by an exact pin of the same candidate',
    changes: ['--family', 'sol'],
    concurrentProfile: { model: exact, effort: 'high' },
    expectedCode: 1,
    expectedText: 'cannot set profile: The profile changed while the catalogue was being read; nothing was written. Run the command again.',
  },
  {
    label: 'retained effort changed',
    changes: ['sol'],
    concurrentProfile: { family: 'sol', effort: 'low' },
    expectedCode: 2,
    expectedText: `existing effort "low" is not supported by model "${exact}". Supported depths: high. `
      + 'Supply a supported effort explicitly. Nothing written.',
  },
]) {
  test(`a family write retry reuses the catalogue when the ${label}`, async (t) => {
    const data = fixture(t, { family: 'sol', effort: 'high' });
    const intruder = JSON.stringify({ models: { ...data.models, build: concurrentProfile } });
    const open = fsp.open;
    let attempts = 0;
    t.mock.method(fsp, 'open', async (...args) => {
      // Plan_56 D44: a competing edit after validation forces the config transform to retry.
      if (String(args[0]).endsWith('.tmp') && ++attempts === 1) {
        fs.writeFileSync(data.configPath, intruder, 'utf8');
      }
      return open(...args);
    });
    let fetches = 0;
    const result = await set(changes, { ...data, fetchCatalogue: () => {
      fetches += 1;
      assert.equal(fs.existsSync(`${data.configPath}.lock`), false);
      return JSON.stringify({ models: [exact, 'gpt-6.2-luna'].map((slug) => ({
        slug, visibility: 'list', supported_reasoning_levels: [{ effort: 'high' }],
      })) });
    } });
    assert.equal(result.exitCode, expectedCode);
    assert.equal(result.output, `llm-bridge model: ${expectedText}`);
    assert.equal(attempts, 1);
    assert.equal(fetches, 1);
    assert.equal(fs.readFileSync(data.configPath, 'utf8'), intruder);
    assert.deepEqual(fs.readdirSync(path.dirname(data.configPath)), ['config.json']);
  });
}
