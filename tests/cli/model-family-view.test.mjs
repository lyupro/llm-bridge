/** OW-094 B6a previews family candidates and binds speed confirmation to the previewed slug. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { model } from '../../cli/model.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const older = 'gpt-6.2-sol';
const candidate = 'gpt-6.10-sol';
const luna = 'gpt-6.10-luna';
const tier = { id: 'fast-fixture', description: 'Faster response' };

function entry(slug, overrides = {}) {
  return {
    slug, visibility: 'list', supported_reasoning_levels: [{ effort: 'medium' }], service_tiers: [tier],
    ...overrides,
  };
}

function fixture(t, models) {
  const root = makeTempTree('model-family-view-');
  t.after(() => removeTempTree(root));
  const configPath = path.join(root, 'config.json');
  const source = JSON.stringify({ models });
  fs.writeFileSync(configPath, source, 'utf8');
  return { configPath, codexHome: root, env: { LLM_BRIDGE_HOME: root }, source };
}

function profileRow(output, role) {
  return output.split('\n').find((line) => line.startsWith(`${role} `));
}

function assertUnchanged({ configPath, source }) {
  assert.equal(fs.readFileSync(configPath, 'utf8'), source);
}

test('model shows a family candidate, its config provenance and the fresh-launch preview note', async (t) => {
  const data = fixture(t, { build: { family: 'sol' }, scout: { model: 'scout-pin' } });
  const result = await model([], { ...data, fetchCatalogue: () => JSON.stringify({
    models: [entry(older), entry(candidate), entry('gpt-7-sol', { visibility: 'hide' })],
  }) });
  assert.equal(result.exitCode, 0, result.output);
  const build = profileRow(result.output, 'build');
  assert.ok(build.includes(`family sol: ${candidate} (current candidate)`), build);
  assert.match(build, /model: config file \(family sol\)/);
  assert.match(profileRow(result.output, 'scout'), /^scout +scout-pin +.*model: config file;/);
  assert.match(result.output, /Family preview: .*newest listed model now.*re-resolved on each fresh launch/);
  assertUnchanged(data);
});

test('model stays offline when every role is pinned, partial or unset', async (t) => {
  const data = fixture(t, { build: { model: 'build-pin' }, scout: { effort: 'medium' } });
  let fetches = 0;
  const result = await model([], { ...data, fetchCatalogue: () => {
    fetches += 1;
    throw new Error('unexpected fetch');
  } });
  assert.equal(fetches, 0);
  assert.equal(result.exitCode, 0, result.output);
  assert.match(profileRow(result.output, 'build'), /^build +build-pin /);
  assert.match(profileRow(result.output, 'scout'), /Codex default \(not pinned\)/);
  assert.doesNotMatch(result.output, /Family preview/);
});

test('family roles share one catalogue read and a selector refusal affects only its row', async (t) => {
  const data = fixture(t, { build: { family: 'sol' }, advisor: { family: 'luna' }, review: { family: 'astra' } });
  let fetches = 0;
  const result = await model([], { ...data, fetchCatalogue: () => {
    fetches += 1;
    return JSON.stringify({ models: [entry(candidate), entry(luna)] });
  } });
  assert.equal(fetches, 1);
  assert.equal(result.exitCode, 0, result.output);
  assert.ok(profileRow(result.output, 'build').includes(`family sol: ${candidate} (current candidate)`));
  assert.ok(profileRow(result.output, 'advisor').includes(`family luna: ${luna} (current candidate)`));
  assert.match(profileRow(result.output, 'review'), /family astra: candidate unavailable — No listed Codex model in family astra\./);
});

test('a catalogue failure leaves the family and exact-pin rows visible with exit zero', async (t) => {
  const data = fixture(t, { build: { family: 'sol' }, review: { family: 'astra' }, scout: { model: 'scout-pin' } });
  let fetches = 0;
  const result = await model([], { ...data, fetchCatalogue: () => {
    fetches += 1;
    throw new Error('catalogue authentication expired');
  } });
  assert.equal(fetches, 1);
  assert.equal(result.exitCode, 0, result.output);
  for (const [role, family] of [['build', 'sol'], ['review', 'astra']]) {
    assert.ok(profileRow(result.output, role).includes(`family ${family}: candidate unavailable — catalogue authentication expired`));
  }
  assert.match(profileRow(result.output, 'scout'), /^scout +scout-pin +.*model: config file;/);
  assertUnchanged(data);
});

test('model renders the installed-reader error in a family row when the home has no module', async (t) => {
  const data = fixture(t, { build: { family: 'sol' } });
  const result = await model([], data);
  assert.equal(result.exitCode, 0, result.output);
  assert.match(profileRow(result.output, 'build'), /family sol: candidate unavailable — Installed model preview is unavailable/);
  assert.match(profileRow(result.output, 'build'), /Missing or incompatible lib\/model-catalogue\.mjs\. Run llm-bridge install\./);
  assertUnchanged(data);
});

test('speed previews and confirms a family tier using one catalogue read per call before the lock', async (t) => {
  const data = fixture(t, { build: { family: 'sol', effort: 'medium' }, scout: { model: 'scout-pin' } });
  let fetches = 0;
  const options = { ...data, fetchCatalogue: () => {
    fetches += 1;
    assert.equal(fs.existsSync(`${data.configPath}.lock`), false);
    return JSON.stringify({ models: [entry(older, { service_tiers: [] }), entry(candidate)] });
  } };
  const args = ['speed', 'build', tier.id];
  const preview = await model(args, options);
  assert.equal(preview.exitCode, 0, preview.output);
  assert.ok(preview.output.includes(`Preview — build: family sol at medium effort -> family sol (current candidate ${candidate})`));
  assert.ok(preview.output.includes(`Catalogue description: "${tier.description}"`));
  assert.ok(preview.output.includes(`llm-bridge model speed build ${tier.id} confirm=${candidate}`));
  assert.equal(fetches, 1);
  assertUnchanged(data);

  const result = await model([...args, `confirm=${candidate}`], options);
  assert.equal(result.exitCode, 0, result.output);
  assert.ok(result.output.includes(`family sol (current candidate ${candidate}) at medium effort on ${tier.id} tier`));
  assert.equal(fetches, 2);
  assert.deepEqual(JSON.parse(fs.readFileSync(data.configPath, 'utf8')).models, {
    build: { family: 'sol', effort: 'medium', speed: tier.id }, scout: { model: 'scout-pin' },
  });
});

test('a newer candidate blocks the preview confirmation even if it offers the same tier', async (t) => {
  const data = fixture(t, { build: { family: 'sol' } });
  const args = ['speed', 'build', tier.id];
  let fetches = 0;
  const options = { ...data, fetchCatalogue: () => JSON.stringify({
    models: ++fetches === 1 ? [entry(older)] : [entry(older), entry(candidate)],
  }) };
  const preview = await model(args, options);
  assert.equal(preview.exitCode, 0, preview.output);
  assert.ok(preview.output.includes(`llm-bridge model speed build ${tier.id} confirm=${older}`));
  const result = await model([...args, `confirm=${older}`], options);
  assert.equal(result.exitCode, 2, result.output);
  assert.ok(result.output.includes(`family sol candidate changed from "${older}" to "${candidate}"`));
  assert.match(result.output, /Run a fresh speed preview\. Nothing written\./);
  assert.equal(fetches, 2);
  assertUnchanged(data);

  const plain = await model([...args, 'confirm'], options);
  assert.equal(plain.exitCode, 0, plain.output);
  assert.ok(plain.output.includes(`family sol (current candidate ${candidate})`));
  assert.equal(fetches, 3);
});

test('family confirmation refuses an exact pin of the previewed candidate before catalogue access', async (t) => {
  const data = fixture(t, { build: { model: candidate } });
  let fetches = 0;
  const result = await model(['speed', 'build', tier.id, `confirm=${candidate}`], { ...data, fetchCatalogue: () => {
    fetches += 1;
    throw new Error('unexpected fetch');
  } });
  assert.equal(result.exitCode, 2, result.output);
  assert.match(result.output, /build no longer has a configured family\. Run a fresh speed preview\. Nothing written\./);
  assert.equal(fetches, 0);
  assertUnchanged(data);
});

test('speed refuses a tier only the older family member offers and names the current candidate', async (t) => {
  const data = fixture(t, { build: { family: 'sol' } });
  const otherTier = { id: 'other-fixture', description: 'Different tier' };
  for (const suffix of [[], [`confirm=${candidate}`]]) {
    const result = await model(['speed', 'build', tier.id, ...suffix], { ...data, fetchCatalogue: () => JSON.stringify({
      models: [entry(older), entry(candidate, { service_tiers: [otherTier] })],
    }) });
    assert.equal(result.exitCode, 2, result.output);
    assert.equal(result.output, `llm-bridge model: speed "${tier.id}" is not supported by model "${candidate}". `
      + `Accelerated tiers: ${otherTier.id}. Nothing written.`);
    assertUnchanged(data);
  }
});

test('speed refuses a family with no listed candidate and leaves the config intact', async (t) => {
  const data = fixture(t, { build: { family: 'sol' } });
  const result = await model(['speed', 'build', tier.id, 'confirm'], { ...data, catalogue: [] });
  assert.equal(result.exitCode, 2, result.output);
  assert.equal(result.output, 'llm-bridge model: No listed Codex model in family sol. Nothing written.');
  assertUnchanged(data);
});

for (const [label, profile] of [
  ['another family', { family: 'luna' }],
  ['an exact pin of the same candidate', { model: candidate }],
]) {
  test(`family speed write refuses a retry after a concurrent edit to ${label}`, async (t) => {
    const data = fixture(t, { build: { family: 'sol' } });
    const concurrent = JSON.stringify({ models: { build: profile } });
    const open = fsp.open;
    let attempts = 0;
    t.mock.method(fsp, 'open', async (...args) => {
      // Plan_56 D44: a competing publish after validation forces the shared writer to retry.
      if (String(args[0]).endsWith('.tmp') && ++attempts === 1) {
        fs.writeFileSync(data.configPath, concurrent, 'utf8');
      }
      return open(...args);
    });
    let fetches = 0;
    const result = await model(['speed', 'build', tier.id, 'confirm'], { ...data, fetchCatalogue: () => {
      fetches += 1;
      return JSON.stringify({ models: [entry(candidate), entry(luna)] });
    } });
    assert.equal(result.exitCode, 1, result.output);
    assert.match(result.output, /The profile changed while the catalogue was being read; nothing was written/);
    assert.equal(attempts, 1);
    assert.equal(fetches, 1);
    assert.equal(fs.readFileSync(data.configPath, 'utf8'), concurrent);
    assert.deepEqual(fs.readdirSync(path.dirname(data.configPath)), ['config.json']);
  });
}
