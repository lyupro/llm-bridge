/** Guards OW-098 D18 run attempt IDs through a run-store move. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runsMove } from '../../cli/runs-move.mjs';
import { readRunAttemptId } from '../../src/home/lib/meta/run-attempt-id.mjs';
import { publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { withTempTree } from '../temp-tree.mjs';
import { fixture, snapshot } from './runs-move-fixtures.mjs';

test('moving the store preserves run ID outcomes and store bytes', async () => {
  await withTempTree('runs-move-run-id-', (root) => {
    const resolution = fixture(root);
    const recordedId = '12345678-9abc-4def-8abc-123456789abc';
    const legacy = '2026-01-01_000000_legacy';
    const recorded = '2026-01-01_000001.rid1_recorded';
    const missing = '2026-01-01_000002.rid1_missing';
    const runs = [legacy, recorded, missing];

    for (const run of runs) fs.mkdirSync(path.join(resolution.legacyRoot, 'project', run));
    publishRunId(path.join(resolution.legacyRoot, 'project', recorded), recordedId);

    const readIds = (store) => runs.map((run) => readRunAttemptId({ runDir: path.join(store, 'project', run) }));
    const bytes = snapshot(resolution.legacyRoot);
    const before = readIds(resolution.legacyRoot);
    assert.deepEqual(before, [
      {
        runId: 'legacy-v1-aa900a692bb9d621a70246fd89647d3c24ce22bdc238343bc1e5fc4aff8e9582',
        source: 'legacy', reason: null,
      },
      { runId: recordedId, source: 'recorded', reason: null },
      { runId: null, source: null, reason: 'missing' },
    ]);

    const result = runsMove({ resolution, liveRuns: () => [] });
    assert.equal(result.exitCode, 0, result.output);
    assert.deepEqual(readIds(resolution.homeRoot), before);
    assert.deepEqual(snapshot(resolution.homeRoot), bytes);
  });
});
