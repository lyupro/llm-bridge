/** Guards OW-098 D17 historical identity evidence through a run-store move. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runsMove } from '../../cli/runs-move.mjs';
import { readRecordFact } from '../../src/home/lib/meta/record-fact.mjs';
import { readRunRepositoryIdentity } from '../../src/home/lib/meta/run-repository-identity.mjs';
import { IDENTITY_REASON, publishRepositoryIdentity } from '../../src/home/lib/runner/repository-identity.mjs';
import { withTempTree } from '../temp-tree.mjs';
import { fixture, snapshot } from './runs-move-fixtures.mjs';

function readIdentity(store, run) {
  const runDir = path.join(store, 'project', run);
  return readRunRepositoryIdentity({ runDir, statusFact: readRecordFact(path.join(runDir, 'status.json')) });
}

test('moving the store preserves identity bytes, the historical path, and all four outcomes', async () => {
  await withTempTree('runs-move-identity-', (root) => {
    const resolution = fixture(root);
    const oldGitCommonDir = 'Z:\\old-machine\\projects\\repo\\.git';
    const value = { version: 1, gitCommonDir: oldGitCommonDir, rootCommits: ['a'.repeat(40)], reason: null };
    const writerReason = { version: 1, gitCommonDir: oldGitCommonDir, rootCommits: null, reason: IDENTITY_REASON.SHALLOW_HISTORY };
    const cases = [
      { run: 'value', expected: value, record: value },
      { run: 'reason', expected: writerReason, record: writerReason },
      { run: 'legacy', expected: { version: null, gitCommonDir: null, rootCommits: null, reason: 'legacy' } },
      { run: 'missing', expected: { version: null, gitCommonDir: null, rootCommits: null, reason: 'missing' } },
    ];

    for (const { run, record } of cases) {
      const runDir = path.join(resolution.legacyRoot, 'project', run);
      fs.mkdirSync(runDir);
      const status = run === 'legacy' ? { state: 'finished' } : { state: 'finished', repository_identity_expected: true };
      fs.writeFileSync(path.join(runDir, 'status.json'), JSON.stringify(status), 'utf8');
      if (record) publishRepositoryIdentity(runDir, record);
    }

    const expected = cases.map(({ expected }) => expected);
    const before = cases.map(({ run }) => readIdentity(resolution.legacyRoot, run));
    assert.deepEqual(before, expected);
    const bytes = snapshot(resolution.legacyRoot);

    const result = runsMove({ resolution, liveRuns: () => [] });
    assert.equal(result.exitCode, 0, result.output);
    assert.deepEqual(snapshot(resolution.homeRoot), bytes);
    assert.deepEqual(cases.map(({ run }) => readIdentity(resolution.homeRoot, run)), before);
  });
});
