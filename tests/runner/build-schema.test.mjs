import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SCHEMAS } from '../../src/home/lib/runner/schemas.mjs';

test('build report file pattern accepts nonempty single-line names', () => {
  const { pattern } = SCHEMAS['codex-build'].properties.changes.items.properties.file;
  const matches = new RegExp(pattern);
  for (const file of [
    'pkg/fight/CombatSys 3.0/x.inc',
    'src/a&b.mjs',
    'src/comma, file.mjs',
    'src/semicolon; file.mjs',
    'src/{left,right}.mjs',
    'src/[id]/index.mjs',
    'src/literal*.mjs',
    'src/literal?.mjs',
    'src/путь.mjs',
    'src/tab\tname.mjs',
    ' ',
  ]) {
    assert.match(file, matches);
  }
  for (const file of ['', 'src/first\nsecond.mjs', 'src/end.mjs\n', 'x\ry']) {
    assert.doesNotMatch(file, matches);
  }
});
