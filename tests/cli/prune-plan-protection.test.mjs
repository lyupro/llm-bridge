/** Verifies that OW-098 7.4i settlement protection applies before targets enter a prune plan. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempTree } from '../temp-tree.mjs';
import { parsePruneArgs } from '../../cli/prune-args.mjs';
import { prunePlan } from '../../cli/prune-plan.mjs';
import * as judge from '../../src/home/lib/meta/run-rows.mjs';
import * as retention from '../../src/home/lib/retention.mjs';

const NOW = Date.parse('2026-08-06T12:00:00.000Z');
const PROTECTED_RUN = '2026-07-01_090000_unsettled';
const CLEAR_RUN = '2026-07-02_090000_clear';
const LEGACY = { protected: false, reason: 'legacy' };
const UNRECEIPTED = { protected: true, reason: 'unreceipted' };

function makeRun(root, project, name, content) {
  const dir = path.join(root, project, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'events.jsonl'), content, 'utf8');
  return dir;
}

function options(root, settlementCleanupProtection) {
  return {
    runsRootPath: root,
    now: NOW,
    home: {
      judge,
      retention: { ...retention, settlementCleanupProtection },
      retentionConfig: { enabled: true, days: 30 },
    },
  };
}

const protection = (dir) => path.basename(dir) === PROTECTED_RUN ? UNRECEIPTED : LEGACY;

test('prune planning requires the home settlement protection function', () => {
  for (const invalid of [undefined, {}]) {
    assert.throws(() => prunePlan(parsePruneArgs(['alpha']), options(undefined, invalid)), {
      name: 'TypeError',
      message: 'options.home.retention.settlementCleanupProtection must be a function',
    });
  }
});

test('project gentle planning reports a protected run and keeps only its sibling bytes', () => {
  const root = makeTempTree('prune-protection-');
  makeRun(root, 'alpha', PROTECTED_RUN, 'protected transport');
  const sibling = makeRun(root, 'alpha', CLEAR_RUN, 'clear');

  const plan = prunePlan(parsePruneArgs(['alpha']), options(root, protection));

  assert.deepEqual(plan.protected, [{ project: 'alpha', run: PROTECTED_RUN, reason: 'unreceipted' }]);
  assert.deepEqual(plan.actions.map(({ targets, bytes }) => ({ targets, bytes })), [
    { targets: [path.join(sibling, 'events.jsonl')], bytes: 5 },
  ]);
  assert.equal(plan.bytes, 5);
});

test('all-projects gentle planning collects protection across projects and plans all clear runs', () => {
  const root = makeTempTree('prune-protection-');
  makeRun(root, 'alpha', PROTECTED_RUN, 'protected transport');
  makeRun(root, 'alpha', CLEAR_RUN, 'clear');
  makeRun(root, 'beta', PROTECTED_RUN, 'another protected transport');
  makeRun(root, 'gamma', CLEAR_RUN, 'clear again');

  const plan = prunePlan(parsePruneArgs(['--all-projects']), options(root, protection));

  assert.deepEqual(plan.protected, [
    { project: 'alpha', run: PROTECTED_RUN, reason: 'unreceipted' },
    { project: 'beta', run: PROTECTED_RUN, reason: 'unreceipted' },
  ]);
  assert.deepEqual(plan.actions.map(({ project, run, bytes }) => ({ project, run, bytes })), [
    { project: 'alpha', run: CLEAR_RUN, bytes: 5 },
    { project: 'gamma', run: CLEAR_RUN, bytes: 11 },
  ]);
  assert.equal(plan.bytes, 16);
});

test('named gentle planning refuses a protected candidate even with force', () => {
  const root = makeTempTree('prune-protection-');
  makeRun(root, 'alpha', PROTECTED_RUN, 'protected transport');

  for (const flags of [[], ['-f']]) {
    const result = prunePlan(parsePruneArgs(['alpha', PROTECTED_RUN, ...flags]), options(root, protection));
    assert.deepEqual(Object.keys(result), ['error']);
    assert.ok(result.error.includes(`run "${PROTECTED_RUN}" in project "alpha"`));
    assert.match(result.error, /protected.*\bunreceipted\b/);
  }
});

test('named purge refuses to remove a protected run even with force', () => {
  const root = makeTempTree('prune-protection-');
  const dir = makeRun(root, 'alpha', PROTECTED_RUN, 'protected transport');

  for (const flags of [[], ['-f']]) {
    const result = prunePlan(parsePruneArgs(['alpha', PROTECTED_RUN, '--purge', ...flags]), options(root, protection));
    assert.deepEqual(Object.keys(result), ['error']);
    assert.ok(result.error.includes(`"${dir}"`));
    assert.match(result.error, /1 protected attempt.*\bunreceipted\b/);
  }
});

test('project purge returns the D26 refusal with a nested protected attempt even with force', () => {
  const root = makeTempTree('prune-protection-');
  const parent = makeRun(root, 'alpha', CLEAR_RUN, 'clear');
  makeRun(parent, 'archive', PROTECTED_RUN, 'protected transport');

  const result = prunePlan(parsePruneArgs(['alpha', '--purge', '-f']), options(root, protection));

  assert.deepEqual(Object.keys(result), ['error']);
  assert.match(result.error, /Whole-project purge is disabled because a run can register during deletion/);
});

test('named-run purge refuses a protected attempt nested below an ordinary run even with force', () => {
  const root = makeTempTree('prune-protection-');
  const parent = makeRun(root, 'alpha', CLEAR_RUN, 'clear');
  const nested = makeRun(parent, 'archive', PROTECTED_RUN, 'protected transport');

  const result = prunePlan(parsePruneArgs(['alpha', CLEAR_RUN, '--purge', '-f']), options(root, protection));

  assert.deepEqual(Object.keys(result), ['error']);
  assert.ok(result.error.includes(`"${parent}"`));
  assert.match(result.error, /1 protected attempt/);
  assert.ok(result.error.includes(`"${nested}"`));
  assert.match(result.error, /\bunreceipted\b/);
});

test('project and named-run purge refuse an unreadable subtree with and without protected attempts', (t) => {
  const root = makeTempTree('prune-protection-');
  const parent = makeRun(root, 'alpha', CLEAR_RUN, 'clear');
  const unreadable = path.join(parent, 'unreadable');
  fs.mkdirSync(unreadable);
  const { readdirSync } = fs;
  // Inject the failure for this directory so Windows permissions do not determine the result.
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === unreadable) throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    return readdirSync(dir, ...args);
  });

  const result = prunePlan(parsePruneArgs(['alpha', '--purge', '-f']), options(root, () => LEGACY));
  const namedArgs = parsePruneArgs(['alpha', CLEAR_RUN, '--purge', '-f']);
  const named = prunePlan(namedArgs, options(root, () => LEGACY));

  assert.deepEqual(Object.keys(result), ['error']);
  assert.match(result.error, /Whole-project purge is disabled because a run can register during deletion/);
  assert.deepEqual(Object.keys(named), ['error']);
  assert.ok(named.error.includes(`"${parent}"`));
  assert.ok(named.error.includes(`unreadable path "${unreadable}"`));

  const first = makeRun(parent, 'archive-a', PROTECTED_RUN, 'protected transport');
  makeRun(parent, 'archive-b', PROTECTED_RUN, 'more protected transport');
  const combined = prunePlan(parsePruneArgs(['alpha', '--purge', '-f']), options(root, protection));
  assert.deepEqual(Object.keys(combined), ['error']);
  assert.match(combined.error, /Whole-project purge is disabled because a run can register during deletion/);
  const namedCombined = prunePlan(namedArgs, options(root, protection));
  assert.deepEqual(Object.keys(namedCombined), ['error']);
  assert.match(namedCombined.error, /2 protected attempts?/);
  assert.ok(namedCombined.error.includes(`"${first}" (unreceipted)`));
  assert.ok(namedCombined.error.includes(`unreadable path "${unreadable}"`));
});

test('a clear plan preserves the original keys, key order, and values', () => {
  const root = makeTempTree('prune-protection-');
  const dir = makeRun(root, 'alpha', CLEAR_RUN, 'clear');
  const target = path.join(dir, 'events.jsonl');
  const args = parsePruneArgs(['alpha']);
  const plan = prunePlan(args, options(root, protection));

  assert.deepEqual(plan, prunePlan(args, options(root, () => LEGACY)));
  assert.equal(Object.hasOwn(plan, 'protected'), false);
  assert.equal(JSON.stringify(plan), JSON.stringify({
    root,
    scope: 'project',
    strategy: 'gentle',
    project: 'alpha',
    run: null,
    olderThan: { kind: 'duration', amount: 30, unit: 'd' },
    actions: [{
      kind: 'run',
      strategy: 'gentle',
      project: 'alpha',
      run: CLEAR_RUN,
      path: dir,
      files: [{ name: 'events.jsonl', path: target, bytes: 5 }],
      targets: [target],
      bytes: 5,
    }],
    note: null,
    bytes: 5,
  }));
});

test('gentle planning consults protection only for runs that would get an action', () => {
  const root = makeTempTree('prune-protection-');
  const candidate = makeRun(root, 'alpha', CLEAR_RUN, 'clear');
  const kept = makeRun(root, 'alpha', PROTECTED_RUN, 'kept');
  const recent = makeRun(root, 'alpha', '2026-08-06_110000_recent', 'recent');
  const empty = path.join(root, 'alpha', '2026-07-03_090000_empty');
  fs.mkdirSync(empty);
  const consulted = [];
  const settings = options(root, (dir) => {
    consulted.push(dir);
    return dir === candidate ? LEGACY : UNRECEIPTED;
  });
  settings.home.judge = {
    ...judge,
    projectRunRows: (dir) => judge.projectRunRows(dir).map((row) => ({
      ...row,
      keep: row.run === path.basename(kept),
    })),
  };

  for (const scope of [['alpha'], ['--all-projects'], ['alpha', CLEAR_RUN]]) {
    consulted.length = 0;
    const plan = prunePlan(parsePruneArgs(scope), settings);
    assert.deepEqual(consulted, [candidate]);
    assert.deepEqual(plan.actions.map((action) => action.path), [candidate]);
  }

  consulted.length = 0;
  assert.match(prunePlan(parsePruneArgs(['alpha', PROTECTED_RUN]), settings).error, /may still be alive/);
  const namedRecent = prunePlan(parsePruneArgs(['alpha', path.basename(recent), '--older-than', '30d']), settings);
  assert.deepEqual(namedRecent.actions, []);
  assert.deepEqual(consulted, []);
});

test('purge planning preserves keep and age refusals before inspecting the footprint', () => {
  const root = makeTempTree('prune-protection-');
  const kept = '2026-07-01_090000_kept';
  makeRun(root, 'busy', kept, 'kept');
  const recent = '2026-08-06_110000_recent';
  makeRun(root, 'alpha', recent, 'recent');
  const consulted = [];
  const settings = options(root, (dir) => {
    consulted.push(dir);
    return UNRECEIPTED;
  });
  settings.home.judge = {
    ...judge,
    projectRunRows: (dir) => judge.projectRunRows(dir).map((row) => ({ ...row, keep: row.run === kept })),
  };

  const namedKept = prunePlan(parsePruneArgs(['busy', kept, '--purge', '-f']), settings);
  assert.match(namedKept.error, /may still be alive/);
  const projectKept = prunePlan(parsePruneArgs(['busy', '--purge', '-f']), settings);
  assert.match(projectKept.error, /Whole-project purge is disabled because a run can register during deletion/);
  const namedRecent = prunePlan(parsePruneArgs(['alpha', recent, '--purge', '--older-than', '30d']), settings);
  assert.deepEqual(namedRecent.actions, []);
  const projectRecent = prunePlan(parsePruneArgs(['alpha', '--purge', '--older-than', '30d']), settings);
  assert.match(projectRecent.error, /Whole-project purge is disabled because a run can register during deletion/);
  assert.deepEqual(consulted, []);
});
