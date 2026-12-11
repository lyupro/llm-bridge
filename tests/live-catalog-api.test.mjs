/** Verifies that OW-116 D4's home API uses the publisher's locked view and the reader's validated coverage. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { LIVE_CATALOG_PROTOCOL, liveCatalogCoverage, reconcileLiveCatalog } from '../src/home/lib/live-catalog-api.mjs';
import { catalogChecksum } from '../src/home/lib/live-catalog.mjs';
import { makeTempTree, removeTempTree } from './temp-tree.mjs';

test('home catalog API rereads malformed activation under the root lock and reports validated coverage', async (t) => {
  const root = makeTempTree('live-catalog-api-');
  t.after(() => removeTempTree(root));
  const activation = path.join(root, '.live-catalog-activation.json');
  const generation = 'new-cutover';
  await fs.writeFile(activation, '{', 'utf8');
  assert.equal(LIVE_CATALOG_PROTOCOL, 1);
  assert.deepEqual(liveCatalogCoverage(root), {
    coverage: 'unknown', reason: 'catalog activation record is malformed JSON',
  });

  let releases = 0;
  const result = await reconcileLiveCatalog(root, {
    acquireLock: async () => {
      await fs.writeFile(activation, JSON.stringify({ mode: 'catalog', generation }), 'utf8');
      await fs.writeFile(path.join(root, '.live-catalog.json'), JSON.stringify({
        schema: 1, generation, checksum: catalogChecksum([]), entries: [],
      }), 'utf8');
      return { held: true, release: async () => { releases += 1; } };
    },
  });
  assert.deepEqual(result, { applied: true, changed: false, withdrawn: [] });
  assert.equal(releases, 1);
  assert.deepEqual(liveCatalogCoverage(root), { coverage: 'idle', generation });
});
