/** Guards OW-116 D4's activation shortcut and installed-home protocol validation. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { loadHomeLiveCatalog, skipLiveCatalog } from '../../cli/home-live-catalog.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

test('activation shortcut accepts only ENOENT and explicit legacy', async (t) => {
  const root = makeTempTree('home-live-activation-');
  t.after(() => removeTempTree(root));
  const file = path.join(root, '.live-catalog-activation.json');
  assert.equal(skipLiveCatalog(root), true);
  await fs.mkdir(file);
  assert.equal(skipLiveCatalog(root), false);
  await fs.rmdir(file);
  for (const [activation, skip] of [
    ['{"mode":"legacy"}', true], ['\uFEFF{"mode":"legacy"}', true],
    ['{"mode":"catalog","generation":"g"}', false],
    ['{"mode":"catalog"}', false], ['{"mode":"other"}', false], ['{', false], ['null', false],
  ]) {
    await fs.writeFile(file, activation, 'utf8');
    assert.equal(skipLiveCatalog(root), skip, activation);
  }
});

for (const [name, source, expected] of [
  ['missing module', null, /Cannot find module/],
  ['missing reconciler', 'export const liveCatalogCoverage = () => ({});', /reconcileLiveCatalog is not a function/],
  ['missing reader', 'export const reconcileLiveCatalog = async () => ({});', /liveCatalogCoverage is not a function/],
]) {
  test(`installed catalog loader rejects a ${name}`, async (t) => {
    const homeRoot = makeTempTree('home-live-loader-');
    t.after(() => removeTempTree(homeRoot));
    if (source !== null) {
      const lib = path.join(homeRoot, 'lib');
      await fs.mkdir(lib);
      await fs.writeFile(path.join(lib, 'live-catalog-api.mjs'), `export const LIVE_CATALOG_PROTOCOL = 1;\n${source}\n`, 'utf8');
    }
    const { error } = await loadHomeLiveCatalog('doctor', { homeRoot });
    assert.match(error, expected);
    assert.ok(error.includes(homeRoot));
    assert.match(error, /Run llm-bridge update\.$/);
  });
}
