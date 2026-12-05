/** Covers the Plan_85 A2b2b inspection results and the hook's read-only boundary. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { withActionRow } from '../../src/home/lib/runner/args.mjs';
import { inspectAttachTarget } from '../../src/home/lib/runner/attach-target.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { attaching, deadPid, fixture, order, run, running } from './attach-fixtures.mjs';

const firstRun = '2026-08-04_090000_async-start';
const nextRun = '2026-08-04_090001_async-start';

function snapshot(runsRoot) {
  return fs.readdirSync(runsRoot, { recursive: true }).sort().map((name) => {
    const file = path.join(runsRoot, name);
    const stat = fs.statSync(file);
    return { name, size: stat.size, mtimeMs: stat.mtimeMs, bytes: stat.isFile() ? fs.readFileSync(file) : null };
  });
}

function inspectReadOnly(t, args) {
  const before = snapshot(args.runsRoot);
  const log = t.mock.method(console, 'log', () => {});
  try {
    const result = inspectAttachTarget(args);
    assert.equal(log.mock.callCount(), 0);
    assert.deepEqual(snapshot(args.runsRoot), before);
    return result;
  } finally {
    log.mock.restore();
  }
}

function setup(t) {
  const runsRoot = fixture(t);
  const repo = path.join(runsRoot, 'repo');
  return { runsRoot, repo, args: order(runsRoot, repo) };
}

test('inspection misses an order without runs', (t) => {
  const { args } = setup(t);
  assert.deepEqual(inspectReadOnly(t, args), { kind: 'miss' });
});

test('inspection requires an agent when it reads the chain', (t) => {
  const { args } = setup(t);
  assert.throws(() => inspectAttachTarget({ ...args, agent: undefined }), {
    name: 'TypeError', message: 'Missing or invalid pass identity policy for agent: undefined',
  });
});

test('no-wait inspection reports no run without announcing pending', (t) => {
  const { args } = setup(t);
  assert.deepEqual(inspectReadOnly(t, { ...args, noWait: true }), { kind: 'no-run' });
});

test('inspection returns the same owner refusal that attach prints', async (t) => {
  const { runsRoot, repo, args } = setup(t);
  run(runsRoot, firstRun, running(repo, { task_hash: 'another-task' }));

  const { kind, refusal } = inspectReadOnly(t, args);
  assert.equal(kind, 'refusal');
  assert.equal(refusal.action, 'usage');
  assert.equal(refusal.exit, EXIT.USAGE);
  assert.doesNotMatch(refusal.text, /^Action:/m);
  assert.deepEqual(await attaching(args), {
    code: refusal.exit, lines: [withActionRow(refusal.text, refusal.action)],
  });
});

test('inspection refuses a changed advisor ledger before returning a target', (t) => {
  const { runsRoot, repo, args } = setup(t);
  run(runsRoot, firstRun, running(repo, { agent: 'codex-advisor' }), {
    'advisor-task.json': JSON.stringify({ decisions: path.join(repo, 'frozen-ledger.md') }),
    'reply.txt': 'OK — saved advisor answer\n',
  });

  const { kind, refusal } = inspectReadOnly(t, { ...args, agent: 'codex-advisor', decisions: path.join(repo, 'new-ledger.md') });
  assert.equal(kind, 'refusal');
  assert.equal(refusal.action, 'usage');
  assert.equal(refusal.exit, EXIT.USAGE);
  assert.doesNotMatch(refusal.text, /^Action:/m);
  assert.match(refusal.text, /frozen-ledger\.md/);
  assert.match(refusal.text, /new-ledger\.md/);
});

test('inspection selects a saved reply even when its worker is alive', (t) => {
  const { runsRoot, repo, args } = setup(t);
  const status = running(repo);
  run(runsRoot, firstRun, status, { 'reply.txt': 'OK — saved answer\n' });

  assert.deepEqual(inspectReadOnly(t, args), {
    kind: 'target', entry: { run: firstRun, status }, started: [firstRun], state: 'saved', successorLive: false,
  });
});

test('inspection picks the newest live run even when its verdict is already recorded', (t) => {
  const { runsRoot, repo, args } = setup(t);
  const status = running(repo);
  run(runsRoot, firstRun, status, { 'reply.txt': 'OK — earlier answer\n' });
  run(runsRoot, nextRun, status, { 'meta.json': JSON.stringify({ status: 'OK' }) });

  assert.deepEqual(inspectReadOnly(t, args), {
    kind: 'target', entry: { run: nextRun, status }, started: [firstRun, nextRun], state: 'live', successorLive: false,
  });
});

test('inspection selects a metadata-only capacity silence verdict after the worker stops', (t) => {
  const { runsRoot, repo, args } = setup(t);
  const status = running(repo, { pid: deadPid(), agent: 'codex-scout' });
  run(runsRoot, firstRun, status, {
    'meta.json': JSON.stringify({ status: 'FAIL', stop_fact: { kind: 'capacity-then-silence', version: 1 } }),
  });

  assert.deepEqual(inspectReadOnly(t, { ...args, agent: 'codex-scout' }), {
    kind: 'target', entry: { run: firstRun, status, metadataOnly: true }, started: [firstRun],
    state: 'metadata-only', successorLive: false,
  });
});

test('inspection reports a live started automatic successor on the saved parent', (t) => {
  const { runsRoot, repo, args } = setup(t);
  const status = running(repo, { state: 'finished', recovery: { automatic: true, child: nextRun } });
  run(runsRoot, firstRun, status, { 'reply.txt': 'FAIL — parent answer\n' });
  run(runsRoot, nextRun, running(repo, {
    resumed_from: firstRun,
    recovery: { automatic: true, attempt: 2, parent: firstRun },
  }));

  assert.deepEqual(inspectReadOnly(t, args), {
    kind: 'target', entry: { run: firstRun, status }, started: [firstRun, nextRun], state: 'saved', successorLive: true,
  });
});
