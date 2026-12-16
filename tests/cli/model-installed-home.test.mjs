/** OW-094 D3 guards model previews against the package/home skew seen in guidance (OW-097 D8). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { install } from '../../cli/install.mjs';
import { readModelCatalogue } from '../../cli/installed-model-catalogue.mjs';
import { hostFixture } from './doctor-fixtures.mjs';

const BIN = fileURLToPath(new URL('../../bin/llm-bridge.mjs', import.meta.url));
const MODULE_FILE = 'lib/model-catalogue.mjs';
const FAMILY_FILE = 'lib/codex-model-family.mjs';
const MODEL_ID = 'installed-home-catalogue-only';
const TIER_ID = 'fixture-tier';
const TIER_DESCRIPTION = 'Tier from the installed catalogue';
// OW-094 D3: the raw fetch fails if the CLI bypasses the installed home's shared reader.
const CATALOGUE_TEXT = JSON.stringify({ models: [{ slug: MODEL_ID }] });
const FETCH_EXPORT = 'export function fetchCatalogue() { throw new Error("use the shared reader"); }';
const PARSE_EXPORT = `export function parseCatalogue(text) {
  return JSON.parse(text).models.map(({ slug }) => ({
    slug,
    supportedReasoningLevels: [],
    serviceTiers: [{ id: ${JSON.stringify(TIER_ID)}, description: ${JSON.stringify(TIER_DESCRIPTION)} }],
  }));
}`;
const READ_EXPORT = `export const readLiveCatalogue = async () => parseCatalogue(${JSON.stringify(CATALOGUE_TEXT)});`;
const READER_SOURCE = [FETCH_EXPORT, PARSE_EXPORT, READ_EXPORT].join('\n');

async function installedHost(t) {
  const host = await hostFixture(t);
  const result = await install({ host });
  assert.equal(result.exitCode, 0, result.output);
  return {
    root: host.brandRoot,
    cataloguePath: path.join(host.brandRoot, MODULE_FILE),
    familyPath: path.join(host.brandRoot, FAMILY_FILE),
    configPath: path.join(host.brandRoot, 'config.json'),
  };
}

function runModel(profile, root, ...args) {
  const result = spawnSync(process.execPath, isolatedNodeArgs(profile, [BIN, 'model', ...args]), {
    env: { ...process.env, LLM_BRIDGE_HOME: root },
    encoding: 'utf8', windowsHide: true, timeout: 10_000,
  });
  assert.ifError(result.error);
  return result;
}

function assertUnavailable(result, root, missing, action) {
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.equal(result.stdout,
    `Installed model preview is unavailable in ${root}. Missing or incompatible ${missing}. Run llm-bridge ${action}.\n`);
  assert.equal(result.stderr, '');
}

test('model list, set and speed use the installed shared reader', async (t) => {
  const { root, cataloguePath, configPath } = await installedHost(t);
  const profile = makeAccountProfile();
  await fs.writeFile(cataloguePath, READER_SOURCE, 'utf8');

  // OW-094 B1b keeps the row reader entry point in the installed catalogue loader.
  const rows = await readModelCatalogue({ env: { LLM_BRIDGE_HOME: root } });
  assert.deepEqual(rows.map(({ slug }) => slug), [MODEL_ID]);

  const list = runModel(profile, root, 'list');
  assert.equal(list.status, 0, list.stderr || list.stdout);
  assert.ok(list.stdout.includes(MODEL_ID), list.stdout);

  const set = runModel(profile, root, 'set', 'build', MODEL_ID);
  assert.equal(set.status, 0, set.stderr || set.stdout);
  const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
  assert.equal(config.models.build.model, MODEL_ID);

  const speed = runModel(profile, root, 'speed', 'build', TIER_ID);
  assert.equal(speed.status, 0, speed.stderr || speed.stdout);
  assert.ok(speed.stdout.includes(TIER_DESCRIPTION), speed.stdout);
});

test('missing installed reader requires update and leaves the pinned profile byte-identical', async (t) => {
  const { root, cataloguePath, configPath } = await installedHost(t);
  const profile = makeAccountProfile();
  await fs.writeFile(cataloguePath, READER_SOURCE, 'utf8');
  const set = runModel(profile, root, 'set', 'build', MODEL_ID);
  assert.equal(set.status, 0, set.stderr || set.stdout);
  const before = await fs.readFile(configPath);
  await fs.unlink(cataloguePath);

  assertUnavailable(runModel(profile, root, 'list'), root, MODULE_FILE, 'update');
  assertUnavailable(runModel(profile, root, 'set', 'build', MODEL_ID), root, MODULE_FILE, 'update');
  assert.deepEqual(await fs.readFile(configPath), before);
  assertUnavailable(runModel(profile, root, 'speed', 'build', TIER_ID, 'confirm'), root, MODULE_FILE, 'update');
  assert.deepEqual(await fs.readFile(configPath), before);
});

for (const [problem, source, missing] of [
  ['missing parse export', `${FETCH_EXPORT}\n${READ_EXPORT}`, 'parseCatalogue'],
  ['non-function fetch export', `export const fetchCatalogue = 0;\n${PARSE_EXPORT}\n${READ_EXPORT}`, 'fetchCatalogue'],
  ['missing shared reader export', `${FETCH_EXPORT}\n${PARSE_EXPORT}`, 'readLiveCatalogue'],
  ['import failure', 'throw new Error("fixture import failure");', MODULE_FILE],
]) {
  test(`model set refuses a reader with ${problem} without changing config`, async (t) => {
    const { root, cataloguePath, configPath } = await installedHost(t);
    const profile = makeAccountProfile();
    const before = await fs.readFile(configPath);
    await fs.writeFile(cataloguePath, source, 'utf8');

    assertUnavailable(runModel(profile, root, 'set', 'build', MODEL_ID), root, missing, 'update');
    assert.deepEqual(await fs.readFile(configPath), before);
  });
}

test('missing installation requires install before model set can create config', async (t) => {
  const { brandRoot } = await hostFixture(t);
  assertUnavailable(runModel(makeAccountProfile(), brandRoot, 'set', 'build', MODEL_ID), brandRoot, MODULE_FILE, 'install');
  await assert.rejects(fs.readFile(path.join(brandRoot, 'config.json')), { code: 'ENOENT' });
});

test('model set previews the candidate from the installed selector and saves the family', async (t) => {
  const { root, cataloguePath, familyPath, configPath } = await installedHost(t);
  const profile = makeAccountProfile();
  const fallbackSlug = 'gpt-6.2-sol';
  await fs.writeFile(cataloguePath, `
    ${FETCH_EXPORT}
    ${PARSE_EXPORT}
    export const readLiveCatalogue = async () => [
      { slug: ${JSON.stringify(fallbackSlug)}, hidden: false, supportedReasoningLevels: [], serviceTiers: [] },
      { slug: ${JSON.stringify(MODEL_ID)}, hidden: false, supportedReasoningLevels: [], serviceTiers: [] },
    ];
  `, 'utf8');
  // OW-094 D3: give the installed selector a candidate the bundled selector would never choose.
  await fs.writeFile(familyPath, `
    export const isCodexFamilyWord = (word) => word === 'sol';
    export function selectFamilyModel(rows, word) {
      if (word !== 'sol') throw new Error('expected the requested family');
      const row = rows.find(({ slug }) => slug === ${JSON.stringify(MODEL_ID)});
      return { row, slug: row.slug };
    }
  `, 'utf8');

  const set = runModel(profile, root, 'set', 'build', 'sol');
  assert.equal(set.status, 0, set.stderr || set.stdout);
  assert.ok(set.stdout.includes(`family sol (current candidate ${MODEL_ID})`), set.stdout);
  assert.ok(!set.stdout.includes(fallbackSlug), set.stdout);
  assert.deepEqual(JSON.parse(await fs.readFile(configPath, 'utf8')).models.build, { family: 'sol' });

  const help = runModel(profile, root, 'set', '-h');
  assert.equal(help.status, 0, help.stderr || help.stdout);
  assert.ok(help.stdout.includes('model set <role> --family <family>'), help.stdout);
});

for (const [source, missing] of [
  ['export const isCodexFamilyWord = () => true;', 'selectFamilyModel'],
  ['export const selectFamilyModel = () => {};', 'isCodexFamilyWord'],
]) {
  test(`model set refuses an installed selector missing ${missing} without changing config`, async (t) => {
    const { root, cataloguePath, familyPath, configPath } = await installedHost(t);
    const profile = makeAccountProfile();
    const before = await fs.readFile(configPath);
    await fs.writeFile(cataloguePath, READER_SOURCE, 'utf8');
    await fs.writeFile(familyPath, source, 'utf8');

    assertUnavailable(runModel(profile, root, 'set', 'build', 'sol'), root, missing, 'update');
    assert.deepEqual(await fs.readFile(configPath), before);
  });
}
