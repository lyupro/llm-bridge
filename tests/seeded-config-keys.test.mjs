/**
 * Plan_80 E12: seeded files are written once, so new policy defaults must ship with runtime code.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('seeded config keys require an explicit plan decision to expand', () => {
  const config = JSON.parse(fs.readFileSync(new URL('../src/home/config.json', import.meta.url), 'utf8'));
  assert.deepEqual(
    Object.keys(config).sort(),
    // Plan_85 D50 seeds `reviewUpstream` on purpose: it has no code default, and an installed
    // host without it gets a launch refusal that names the file and key.
    ['hooks', 'plugins', 'retention', 'reviewUpstream'],
    'A new seeded key needs a plan decision because seeded files never reach installed hosts.',
  );
});
