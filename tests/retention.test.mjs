/** Verifies automatic cleanup is narrow, date-based, live-run safe, and best effort. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { cleanupRetention, runIsOlderThan } from '../src/home/lib/retention.mjs';
import { readRunConfig } from '../src/home/lib/run-config.mjs';
import { makeTempTree, removeTempTree } from './temp-tree.mjs';

const NOW = Date.parse('2026-08-06T12:00:00.000Z');

function fixture(t) {
  const root = makeTempTree('retention-');
  t.after(() => removeTempTree(root));
  return root;
}

function makeRun(root, name, files = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), content);
  return dir;
}

function status(runDir, value) {
  fs.writeFileSync(path.join(runDir, 'status.json'), `${JSON.stringify(value)}\n`);
}

function assertAgeInZone(tz, olderThan, cases) {
  const moduleUrl = new URL('../src/home/lib/retention.mjs', import.meta.url);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    const [moduleUrl, data] = process.argv.slice(1);
    const { runIsOlderThan } = await import(moduleUrl);
    const { olderThan, cases } = JSON.parse(data);
    for (const [name, now, expected] of cases) {
      assert.equal(runIsOlderThan(name, olderThan, now), expected, name + ' at ' + now);
    }
  `, moduleUrl.href, JSON.stringify({ olderThan, cases })], {
    env: { ...process.env, TZ: tz },
    encoding: 'utf8',
  });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr);
}

test('duration cutoff is elapsed time across the spring transition', () => {
  const now = '2026-03-29T03:00:00Z';
  assertAgeInZone('Europe/Berlin', { kind: 'duration', amount: 1, unit: 'd' }, [
    ['2026-03-28_035959_before', now, true],
    ['2026-03-28_040000_at', now, false],
    ['2026-03-28_040001_after', now, false],
  ]);
});

test('exact dates use a strict local midnight cutoff', () => {
  assertAgeInZone('Europe/Berlin', { kind: 'date', date: '2026-08-06' }, [
    ['2026-08-05_235959', NOW, true],
    ['2026-08-06_000000', NOW, false],
  ]);
});

test('a run named in the spring-forward gap is never older', () => {
  assertAgeInZone('Europe/Berlin', { kind: 'duration', amount: 1, unit: 'h' }, [
    ['2026-03-29_023000', NOW, false],
  ]);
});

test('a repeated fall-back run time uses the later instant', () => {
  assertAgeInZone('Europe/Berlin', { kind: 'duration', amount: 1, unit: 'h' }, [
    ['2026-10-25_023000', '2026-10-25T02:00:00Z', false],
    ['2026-10-25_023000', '2026-10-25T02:30:00Z', false],
    ['2026-10-25_023000', '2026-10-25T02:30:01Z', true],
    ['2026-10-25_023000.rid1_run', '2026-10-25T02:30:00Z', false],
    ['2026-10-25_023000.rid1_run', '2026-10-25T02:30:01Z', true],
  ]);
});

test('a run named with an invalid calendar date is never older', () => {
  assertAgeInZone('Europe/Berlin', { kind: 'duration', amount: 1, unit: 'h' }, [
    ['2026-02-30_120000', NOW, false],
  ]);
});

test('a skipped local midnight produces no age matches', () => {
  assertAgeInZone('America/Sao_Paulo', { kind: 'date', date: '2018-11-04' }, [
    ['1969-12-30_120000', NOW, false],
    ['2018-11-03_120000', NOW, false],
  ]);
});

test('a repeated local midnight uses the first instant as the cutoff', () => {
  // The clock moved back into October 31 one minute after the first midnight.
  assertAgeInZone('America/Goose_Bay', { kind: 'date', date: '2009-11-01' }, [
    ['2009-10-31_225959', NOW, true],
    ['2009-10-31_233000', NOW, false],
  ]);
});

test('old runs lose only regular transport files and keep metadata and directories', (t) => {
  const root = fixture(t);
  const old = makeRun(root, '2026-07-01_090000_old', {
    'events.jsonl': 'events',
    'stdout-arrivals.jsonl': 'arrivals',
    'stdout-receipts.jsonl': 'receipts',
    'stderr.log': 'stderr',
    'meta.json': '{}',
    'status.json': '{}',
  });
  fs.mkdirSync(path.join(old, 'raw.log'));
  fs.writeFileSync(path.join(old, 'raw.log', 'nested.txt'), 'keep');
  const recent = makeRun(root, '2026-08-06_110000_recent', { 'events.jsonl': 'recent' });
  const undated = makeRun(root, 'manual-run', { 'events.jsonl': 'manual' });

  const result = cleanupRetention(root, { enabled: true, days: 30 }, { now: NOW });

  assert.deepEqual(result, {
    bytes_freed: Buffer.byteLength('events') + Buffer.byteLength('arrivals')
      + Buffer.byteLength('receipts') + Buffer.byteLength('stderr'),
    runs: 1,
    days: 30,
  });
  for (const file of ['events.jsonl', 'stdout-arrivals.jsonl', 'stdout-receipts.jsonl', 'stderr.log']) {
    assert.equal(fs.existsSync(path.join(old, file)), false);
  }
  assert.equal(fs.existsSync(path.join(old, 'meta.json')), true);
  assert.equal(fs.existsSync(path.join(old, 'status.json')), true);
  assert.equal(fs.existsSync(path.join(old, 'raw.log', 'nested.txt')), true);
  assert.equal(fs.existsSync(old), true);
  assert.equal(fs.existsSync(path.join(recent, 'events.jsonl')), true);
  assert.equal(fs.existsSync(path.join(undated, 'events.jsonl')), true);
});

test('a live old run is skipped by the pid probe, even with running status', (t) => {
  const root = fixture(t);
  const live = makeRun(root, '2026-01-01_090000_live', { 'events.jsonl': 'live' });
  status(live, {
    state: 'running',
    pid: process.pid,
    agent: 'codex-build',
    slug: 'live',
    repo: root,
  });

  const result = cleanupRetention(root, { enabled: true, days: 30 }, { now: NOW });

  assert.equal(result, null);
  assert.equal(fs.existsSync(path.join(live, 'events.jsonl')), true);
});

test('disabled cleanup does nothing without reading its day count', (t) => {
  const root = fixture(t);
  const run = makeRun(root, '2026-01-01_090000_disabled', { 'events.jsonl': 'keep' });
  const config = { enabled: false };
  Object.defineProperty(config, 'days', { get() { throw new Error('days must not be read'); } });

  assert.equal(cleanupRetention(root, config, { now: NOW }), null);
  assert.equal(fs.existsSync(path.join(run, 'events.jsonl')), true);
});

test('the retention fallback matches the seed with no config file or no retention block', (t) => {
  const root = fixture(t);
  const file = path.join(root, 'config.json');
  const seed = JSON.parse(fs.readFileSync(new URL('../src/home/config.json', import.meta.url), 'utf8'));

  assert.deepEqual(readRunConfig(file).retention, seed.retention);
  fs.writeFileSync(file, '{"hooks": true}', 'utf8');
  assert.deepEqual(readRunConfig(file).retention, seed.retention);
});

test('retention configuration refuses malformed enabled values but ignores disabled days', (t) => {
  const root = fixture(t);
  const file = path.join(root, 'run-config.json');
  fs.writeFileSync(file, JSON.stringify({ retention: { enabled: false, days: 'ignored' } }));
  assert.deepEqual(readRunConfig(file).retention, { enabled: false });

  fs.writeFileSync(file, JSON.stringify({ retention: { enabled: 'yes', days: 30 } }));
  assert.throws(() => readRunConfig(file), /retention\.enabled.*true or false/);
  fs.writeFileSync(file, JSON.stringify({ retention: { enabled: true, days: 0 } }));
  assert.throws(() => readRunConfig(file), /retention\.days.*positive number/);
});

test('a throwing filesystem is swallowed so startup can continue', (t) => {
  const root = fixture(t);
  const throwingFs = { readdirSync() { throw new Error('filesystem unavailable'); } };

  assert.doesNotThrow(() => cleanupRetention(root, { enabled: true, days: 30 }, { fs: throwingFs, now: NOW }));
});

test('a marked folder name ages like its unmarked twin for retention and prune alike', () => {
  const threshold = { kind: 'duration', amount: 30, unit: 'd' };
  const now = Date.parse('2026-12-07T00:00:00.000Z');
  for (const [unmarked, marked] of [
    ['2026-10-01_120000_old-run', '2026-10-01_120000.rid1_old-run'],
    ['2026-12-01_120000_young-run', '2026-12-01_120000.rid1_young-run'],
  ]) {
    assert.equal(runIsOlderThan(marked, threshold, now), runIsOlderThan(unmarked, threshold, now), marked);
  }
  assert.equal(runIsOlderThan('2026-10-01_120000.rid1_old-run', threshold, now), true);
  assert.equal(runIsOlderThan('2026-10-01_120000.rid2_old-run', threshold, now), false);
});
