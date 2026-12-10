/** Guards OW-098 D26 against recursive deletion racing with run registration. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { parsePruneArgs } from '../../cli/prune-args.mjs';
import { prunePlan } from '../../cli/prune-plan.mjs';
import { execute, prune } from '../../cli/prune.mjs';
import * as judge from '../../src/home/lib/meta/run-rows.mjs';
import * as retention from '../../src/home/lib/retention.mjs';
import { RUN_FOLDER_MARKER } from '../../src/home/lib/runner/run-id.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const PROJECT = 'alpha';
const RUN = '2026-07-01_090000_attempt';
const MARKED_RUN = `2026-07-01_090000${RUN_FOLDER_MARKER}attempt`;
const NOW = Date.parse('2026-08-06T12:00:00.000Z');
const REASON = 'Whole-project purge is disabled because a run can register during deletion and be deleted with the project.';
const ERROR = `llm-bridge prune: ${REASON} `
  + 'Use llm-bridge prune <project> <run> --purge for one eligible run or llm-bridge prune <project> for gentle cleanup.';

function fixture(run = RUN) {
  const root = makeTempTree('prune-project-purge-refusal-');
  const project = path.join(root, PROJECT);
  const dir = path.join(project, run);
  fs.mkdirSync(dir, { recursive: true });
  const transport = path.join(dir, 'events.jsonl');
  const report = path.join(dir, 'report.md');
  const projectFile = path.join(project, 'project.txt');
  fs.writeFileSync(transport, 'transport\n', 'utf8');
  fs.writeFileSync(report, 'report\n', 'utf8');
  fs.writeFileSync(projectFile, 'project\n', 'utf8');
  const options = {
    runsRootPath: root,
    now: NOW,
    isTTY: true,
    home: { judge, retention, retentionConfig: { enabled: true, days: 30 } },
  };
  return { root, project, dir, transport, report, projectFile, options };
}

function assertIntact({ transport, report, projectFile }) {
  assert.equal(fs.readFileSync(transport, 'utf8'), 'transport\n');
  assert.equal(fs.readFileSync(report, 'utf8'), 'report\n');
  assert.equal(fs.readFileSync(projectFile, 'utf8'), 'project\n');
}

for (const run of [RUN, MARKED_RUN]) {
  for (const age of [[], ['--older-than', '30d']]) {
    for (const force of [[], ['-f']]) {
      const argv = [PROJECT, '--purge', ...age, ...force];
      test(`plan refuses ${argv.join(' ')} with ${run}`, (t) => {
        const tree = fixture(run);
        const inventory = t.mock.fn(judge.projectRunRows);
        const ageRule = t.mock.fn(retention.runIsOlderThan);
        const protection = t.mock.fn(retention.settlementCleanupProtection);
        tree.options.home = {
          judge: { ...judge, projectRunRows: inventory },
          retention: { ...retention, runIsOlderThan: ageRule, settlementCleanupProtection: protection },
        };

        assert.deepEqual(prunePlan(parsePruneArgs(argv), tree.options), { error: ERROR });
        assert.equal(inventory.mock.callCount(), 0);
        assert.equal(ageRule.mock.callCount(), 0);
        assert.equal(protection.mock.callCount(), 0);
        assertIntact(tree);
      });
    }
  }
}

test('bare names and unknown projects are validated before the project purge refusal', () => {
  const { options } = fixture();
  const purge = { purge: true, projectName: 'missing' };
  assert.deepEqual(prunePlan({ ...purge, projectName: '../missing' }, options), {
    error: 'llm-bridge prune: a bare project folder name is required',
  });
  assert.deepEqual(prunePlan({ ...purge, runName: '../run' }, options), {
    error: 'llm-bridge prune: a bare run folder name is required',
  });
  assert.deepEqual(prunePlan(purge, options), {
    error: 'llm-bridge prune: unknown project "missing"',
  });
});

for (const json of [false, true]) {
  test(`forced project purge fails before prompting in ${json ? 'JSON' : 'text'}`, async (t) => {
    const tree = fixture();
    const prompt = t.mock.fn(() => true);
    const flags = json ? ['--json'] : [];

    const result = await prune([PROJECT, '--purge', '-f', ...flags], { ...tree.options, prompt });

    assert.equal(result.exitCode, 1);
    assert.equal(prompt.mock.callCount(), 0);
    if (json) assert.deepEqual(JSON.parse(result.output), { status: 'error', error: ERROR });
    else assert.equal(result.output, ERROR);
    assertIntact(tree);
  });
}

test('execution rejects every target of a prebuilt project purge action before rmSync', async (t) => {
  const tree = fixture();
  const rm = t.mock.method(fs, 'rmSync');
  const targets = [tree.project, tree.projectFile];
  const plan = {
    root: tree.root, scope: 'project', strategy: 'purge', project: PROJECT, run: null, olderThan: null,
    bytes: 25,
    actions: [{
      kind: 'project', strategy: 'purge', project: PROJECT, run: null, path: tree.project,
      files: [], targets, bytes: 25, runs: [RUN],
    }],
  };

  const { exitCode, payload } = await execute(plan, tree.options.home);

  assert.equal(rm.mock.callCount(), 0);
  assert.equal(exitCode, 1);
  assert.equal(payload.status, 'failed');
  assert.deepEqual(payload.failed, targets.map((target) => ({ target, error: REASON })));
  assert.deepEqual(payload.removed, []);
  assert.equal(payload.bytesFreed, 0);
  assertIntact(tree);
});

test('forced named-run purge removes the eligible run and leaves the project file', async () => {
  const tree = fixture();

  const result = await prune([PROJECT, RUN, '--purge', '-f'], { ...tree.options, prompt: () => true });

  assert.equal(result.exitCode, 0);
  assert.equal(fs.existsSync(tree.dir), false);
  assert.equal(fs.readFileSync(tree.projectFile, 'utf8'), 'project\n');
});

test('forced gentle project prune removes only the old run transport', async () => {
  const tree = fixture();

  const result = await prune([PROJECT, '-f'], { ...tree.options, prompt: () => true });

  assert.equal(result.exitCode, 0);
  assert.equal(fs.existsSync(tree.transport), false);
  assert.equal(fs.readFileSync(tree.report, 'utf8'), 'report\n');
  assert.equal(fs.readFileSync(tree.projectFile, 'utf8'), 'project\n');
});
