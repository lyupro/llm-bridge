/** Checks how doctor reports OW-116 catalog coverage for the configured runs root. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { diagnose, renderDoctor } from '../../cli/doctor.mjs';
import { codexProbe, honestInstalledFixture, ownPackage, runsRootFixture } from './doctor-fixtures.mjs';

const generation = 'doctor-fixture';

for (const { mode, entries, status, value } of [
  { mode: 'legacy', status: 'ok', value: 'legacy (catalog not activated, hooks scan every run)' },
  { mode: 'catalog', entries: [], status: 'ok', value: 'idle (0 candidates)' },
  { mode: 'catalog', entries: [['p/one', null], ['p/two', null]], status: 'ok', value: 'candidates (2)' },
  { mode: 'catalog', status: 'warn', value: 'unknown (candidate count unavailable): catalog snapshot is missing' },
]) {
  test(`doctor displays live catalog coverage as ${value}`, async (t) => {
    const root = await runsRootFixture(t);
    const { host } = await honestInstalledFixture(t);
    await fs.writeFile(path.join(root, '.live-catalog-activation.json'), JSON.stringify({ mode, generation }), 'utf8');
    if (entries) {
      const checksum = createHash('sha256').update(JSON.stringify(entries), 'utf8').digest('hex');
      await fs.writeFile(path.join(root, '.live-catalog.json'), JSON.stringify({
        schema: 1, generation, checksum, entries: entries.map(([locator]) => ({ locator })),
      }), 'utf8');
    }

    const result = await diagnose({ host, codexProbe, currentPackage: ownPackage });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.checks.filter(({ key }) => key === 'liveCatalog'), [{ key: 'liveCatalog', status, value }]);
    const lines = renderDoctor(result).split('\n');
    const rootLine = lines.findIndex((line) => line.includes('runsRoot:'));
    assert.ok(rootLine >= 0);
    assert.equal(lines[rootLine + 1], `[${status}] liveCatalog: ${value}`);
  });
}
