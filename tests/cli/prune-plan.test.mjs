/** Verifies prune planning, folder-name age selection, and exact target agreement. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';
import { parsePruneArgs } from '../../cli/prune-args.mjs';
import { prunePlan } from '../../cli/prune-plan.mjs';
import { recursiveSize } from '../../cli/runs-inventory.mjs';
import * as judge from '../../src/home/lib/meta/run-rows.mjs';
import * as retention from '../../src/home/lib/retention.mjs';

const NOW = Date.parse('2026-08-06T12:00:00.000Z');
const home = { judge, retention };

function fixture(t) {
  const root = makeTempTree('prune-plan-');
  t.after(() => removeTempTree(root));
  return root;
}

function makeRun(root, project, run, files = {}) {
  const dir = path.join(root, project, run);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  return dir;
}

test('gentle plans name only transport files and leave the rest outside targets', (t) => {
  const root = fixture(t);
  const run = makeRun(root, 'alpha', '2026-07-01_090000_old', {
    'events.jsonl': 'events',
    'stdout-arrivals.jsonl': 'arrivals',
    'stdout-receipts.jsonl': 'receipts',
    'stderr.log': 'stderr',
    'raw.log': 'raw',
    'meta.json': '{}',
    'state-before.txt': 'tree',
    'report.md': 'report',
  });

  const plan = prunePlan(parsePruneArgs(['alpha']), { runsRootPath: root, now: NOW, home });

  assert.equal(plan.strategy, 'gentle');
  assert.equal(plan.actions.length, 1);
  assert.equal(plan.actions[0].strategy, 'gentle');
  assert.deepEqual(plan.actions[0].targets, [
    'events.jsonl',
    'stdout-arrivals.jsonl',
    'stdout-receipts.jsonl',
    'stderr.log',
    'raw.log',
  ].map((name) => path.join(run, name)));
  assert.equal(plan.bytes, Buffer.byteLength('eventsarrivalsreceiptsstderrraw'));
  assert.equal(fs.existsSync(path.join(run, 'meta.json')), true);
  assert.equal(fs.existsSync(path.join(run, 'state-before.txt')), true);
  assert.equal(fs.existsSync(path.join(run, 'report.md')), true);
});

test('duration and exact-date age filters use folder names, never mtimes', (t) => {
  const root = fixture(t);
  const old = makeRun(root, 'alpha', '2026-08-05_230000_old', { 'events.jsonl': 'old' });
  const recent = makeRun(root, 'alpha', '2026-08-06_110000_recent', { 'events.jsonl': 'recent' });
  const undated = makeRun(root, 'alpha', 'manual-run', { 'events.jsonl': 'manual' });
  const oldTime = new Date('2020-01-01T00:00:00.000Z');
  fs.utimesSync(old, oldTime, oldTime);

  assert.equal(retention.runIsOlderThan(path.basename(old), { kind: 'duration', amount: 12, unit: 'h' }, NOW), true);
  assert.equal(retention.runIsOlderThan(path.basename(recent), { kind: 'date', date: '2026-08-06' }, NOW), false);
  assert.equal(retention.runIsOlderThan(path.basename(undated), { kind: 'duration', amount: 1, unit: 'h' }, NOW), false);

  const plan = prunePlan(parsePruneArgs(['alpha', '--older-than', '12h']), {
    runsRootPath: root,
    now: NOW,
    home,
  });
  assert.deepEqual(plan.actions.map((action) => action.run), [path.basename(old)]);
  assert.equal(fs.existsSync(path.join(recent, 'events.jsonl')), true);
});

test('project purge refuses while named-run purge still plans a sized target', (t) => {
  const root = fixture(t);
  const project = path.join(root, 'alpha');
  const run = '2026-07-01_090000_old';
  const dir = makeRun(root, 'alpha', run, {
    'meta.json': '{}',
    'report.md': 'report',
  });

  const options = { runsRootPath: root, now: NOW, home };
  const refused = prunePlan(parsePruneArgs(['alpha', '--purge']), options);
  assert.match(refused.error, /Whole-project purge is disabled because a run can register during deletion/);

  const plan = prunePlan(parsePruneArgs(['alpha', run, '--purge']), options);
  assert.equal(plan.strategy, 'purge');
  assert.equal(plan.actions.length, 1);
  assert.equal(plan.actions[0].strategy, 'purge');
  assert.deepEqual(plan.actions[0].targets, [dir]);
  assert.equal(plan.bytes, recursiveSize(dir));
  assert.equal(fs.existsSync(project), true);
});

test('all-projects plan is gentle and excludes a recent or undated run', (t) => {
  const root = fixture(t);
  makeRun(root, 'alpha', '2026-07-01_090000_old', { 'events.jsonl': 'old' });
  makeRun(root, 'beta', '2026-08-06_110000_recent', { 'events.jsonl': 'recent' });
  makeRun(root, 'gamma', 'manual-run', { 'events.jsonl': 'manual' });

  const plan = prunePlan(parsePruneArgs(['--all-projects']), { runsRootPath: root, now: NOW, home });

  assert.equal(plan.strategy, 'gentle');
  assert.deepEqual(plan.actions.map((action) => action.project), ['alpha']);
  assert.equal(fs.existsSync(path.join(root, 'beta', '2026-08-06_110000_recent', 'events.jsonl')), true);
  assert.equal(fs.existsSync(path.join(root, 'gamma', 'manual-run', 'events.jsonl')), true);
});

test('a young project purge is refused without applying the gentle age default to named purge', (t) => {
  const root = fixture(t);
  const run = '2026-08-06_010000_fresh';
  const dir = makeRun(root, 'sbx2', run, { 'meta.json': '{}', 'events.jsonl': 'e' });

  const options = { runsRootPath: root, now: NOW, home };
  const refused = prunePlan(parsePruneArgs(['sbx2', '--purge']), options);
  assert.match(refused.error, /Whole-project purge is disabled because a run can register during deletion/);

  // Before 2026-08-06 the implicit 30-day filter reached purges too, so the plan's own fourth
  // scenario answered "nothing to remove" on any project younger than a month.
  const plan = prunePlan(parsePruneArgs(['sbx2', run, '--purge']), options);
  assert.equal(plan.olderThan, null);
  assert.equal(plan.actions.length, 1);
  assert.deepEqual(plan.actions[0].targets, [dir]);
});

test('a refused whole-project purge says why instead of returning an empty plan', (t) => {
  const root = fixture(t);
  makeRun(root, 'mixed', '2026-01-01_090000_old', { 'meta.json': '{}' });
  makeRun(root, 'mixed', '2026-08-05_090000_new', { 'meta.json': '{}' });

  const args = parsePruneArgs(['mixed', '--purge', '--older-than', '30d']);
  const plan = prunePlan(args, { runsRootPath: root, now: NOW, home });

  assert.match(plan.error, /Whole-project purge is disabled because a run can register during deletion/);
});

test('a live run is never a prune target, however the scope is spelled', (t) => {
  const root = fixture(t);
  const live = makeRun(root, 'busy', '2026-01-01_090000_live', {
    'meta.json': '{}',
    'events.jsonl': 'being written right now',
  });
  fs.writeFileSync(path.join(live, 'status.json'), JSON.stringify({
    state: 'running',
    pid: process.pid, // a pid that really answers signal 0
    agent: 'codex-build',
    slug: 'live',
    repo: root,
  }));

  const gentle = prunePlan(parsePruneArgs(['busy']), { runsRootPath: root, now: NOW, home });
  assert.deepEqual(gentle.actions, []);

  const named = prunePlan(
    parsePruneArgs(['busy', '2026-01-01_090000_live']),
    { runsRootPath: root, now: NOW, home },
  );
  assert.match(named.error, /still going/);

  const purge = prunePlan(parsePruneArgs(['busy', '--purge']), { runsRootPath: root, now: NOW, home });
  assert.match(purge.error, /Whole-project purge is disabled because a run can register during deletion/);
});

test('prune planning requires a home with a judge and retention rules', () => {
  const args = parsePruneArgs(['alpha']);
  assert.throws(() => prunePlan(args), { name: 'TypeError', message: /options\.home is required/ });
  assert.throws(() => prunePlan(args, { home: { retention } }), { name: 'TypeError', message: /home\.judge/ });
  assert.throws(() => prunePlan(args, { home: { judge } }), { name: 'TypeError', message: /home\.retention/ });
});

test('prune uses the injected transport list and age rule', (t) => {
  const root = fixture(t);
  const name = 'manual-run';
  const dir = makeRun(root, 'alpha', name, { 'events.jsonl': 'events', 'custom.log': 'transport' });
  const rules = {
    TRANSPORT_FILES: ['custom.log'],
    runIsOlderThan: (run) => run === name,
    settlementCleanupProtection: () => ({ protected: false, reason: 'legacy' }),
  };
  const options = { runsRootPath: root, now: NOW, home: { judge, retention: rules } };

  for (const scope of [['alpha'], ['alpha', name]]) {
    const plan = prunePlan(parsePruneArgs([...scope, '--older-than', '30d']), options);
    assert.deepEqual(plan.actions.map((action) => action.targets), [[path.join(dir, 'custom.log')]]);
  }
});

test('a run the judge keeps may still be alive and is protected in every scope', (t) => {
  const root = fixture(t);
  const run = '2026-01-01_090000_kept';
  makeRun(root, 'busy', run, { 'meta.json': '{}', 'events.jsonl': 'events' });
  const keepingJudge = {
    ...judge,
    projectRunRows: (dir) => judge.projectRunRows(dir).map((row) => {
      assert.equal(row.live, false);
      return { ...row, keep: true };
    }),
  };
  const options = { runsRootPath: root, now: NOW, home: { judge: keepingJudge, retention } };

  for (const scope of [['busy'], ['--all-projects']]) {
    assert.deepEqual(prunePlan(parsePruneArgs(scope), options).actions, []);
  }
  const purge = prunePlan(parsePruneArgs(['busy', '--purge']), options);
  assert.match(purge.error, /Whole-project purge is disabled because a run can register during deletion/);

  for (const flags of [[], ['--purge']]) {
    const named = prunePlan(parsePruneArgs(['busy', run, ...flags]), options);
    assert.equal(named.error, `llm-bridge prune: run "${run}" may still be alive; stop it or wait before pruning`);
  }
});
