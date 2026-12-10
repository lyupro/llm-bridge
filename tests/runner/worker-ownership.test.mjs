import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ownsAttempt, setRun, setWorkerDir } from '../../src/home/lib/runner/run-context.mjs';
import { worker } from '../../src/home/lib/runner/worker.mjs';
import { makeTempTree } from '../temp-tree.mjs';

function fixture(t, { parentRefusal = null, continuation = false, childRefusal = null } = {}) {
  const root = makeTempTree('worker-ownership-');
  const parentDir = path.join(root, 'parent');
  const childDir = path.join(root, 'child');
  const cfg = { agent: 'codex-scout', repo: root, args: ['exec'], budget_minutes: 1, order_id: 'parent-order' };
  const order = { ...cfg, order_id: 'child-order' };
  const calls = [];

  function prepare(dir, config) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'worker.json'), JSON.stringify(config), 'utf8');
    fs.writeFileSync(path.join(dir, 'task.md'), 'fixture task\n', 'utf8');
  }

  function observe(call, dir) {
    const label = dir ? `${call}:${path.basename(dir)}` : call;
    const owners = [parentDir, childDir].filter(ownsAttempt).map((ownedDir) => path.basename(ownedDir));
    calls.push([label, ...owners]);
  }

  prepare(parentDir, cfg);
  t.after(() => {
    setWorkerDir(null);
    setRun(null, null);
  });

  // OW-098 7.4f1: observe refusal ownership when the real writeFailure publishes its verdict.
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to) === 'meta.json') observe('writeFailure', path.dirname(to));
    return rename(from, to);
  });

  const deps = {
    prepareChildHandoff: async () => ({ marked: false }),
    async admitWorker({ runDir }) {
      observe('admit', runDir);
      const reason = runDir === parentDir ? parentRefusal : childRefusal;
      return reason ? { admitted: false, reason, holder: null } : { admitted: true };
    },
    async runCodex(_args, _task, eventsPath) {
      observe('runCodex', path.dirname(eventsPath));
      return { exit: 0, stoppedOnDeadline: false, elapsedMs: 1, stdioDrained: true,
        stop: { trigger: 'exit' } };
    },
    collect(runDir) {
      observe('collect', runDir);
      const allowed = runDir === parentDir && continuation;
      return { meta: {
        status: allowed ? 'LIMIT' : 'OK', reason: 'fixture verdict', finished_at: '2026-12-04T20:05:00.000Z',
        continuation_eligibility: { automatic: { allowed } },
      }, reply: 'fixture reply' };
    },
    reserveRecoveryChild({ parentDir: dir }) {
      observe('reserve', dir);
      prepare(childDir, order);
      return { reserved: true, childDir, childRunId: '23456789-abcd-4efa-9bcd-23456789abcd', order };
    },
    closeWorkerAttempt(runDir) { observe('close', runDir); },
    commitRunRecord({ runDir }) { observe('commit', runDir); },
    exit() { observe('exit'); },
  };

  return { calls, async execute() {
    setWorkerDir(parentDir);
    await worker(parentDir, deps);
  } };
}

test('the initial attempt becomes owned after admission', async (t) => {
  const f = fixture(t);
  await f.execute();
  assert.deepEqual(f.calls, [
    ['admit:parent'], ['runCodex:parent', 'parent'], ['collect:parent', 'parent'],
    ['close:parent', 'parent'], ['commit:parent', 'parent'], ['exit', 'parent'],
  ]);
});

test('a closed initial attempt never becomes owned', async (t) => {
  const f = fixture(t, { parentRefusal: 'closed' });
  await f.execute();
  assert.deepEqual(f.calls, [['admit:parent'], ['exit']]);
});

test('claim timeout writes the failure without owning the attempt', async (t) => {
  const f = fixture(t, { parentRefusal: 'claim-timeout' });
  await f.execute();
  assert.deepEqual(f.calls, [
    ['admit:parent'], ['writeFailure:parent'], ['close:parent'], ['commit:parent'], ['exit'],
  ]);
});

test('a continuation owns the parent pass and waits for admission before owning the child', async (t) => {
  const f = fixture(t, { continuation: true });
  await f.execute();
  assert.deepEqual(f.calls, [
    ['admit:parent'], ['runCodex:parent', 'parent'], ['collect:parent', 'parent'], ['reserve:parent', 'parent'],
    ['close:parent', 'parent'], ['commit:parent', 'parent'], ['admit:child'],
    ['runCodex:child', 'child'], ['collect:child', 'child'], ['close:child', 'child'], ['commit:child', 'child'],
    ['exit', 'child'],
  ]);
});

test('a refused continuation child never becomes owned', async (t) => {
  const f = fixture(t, { continuation: true, childRefusal: 'claim-timeout' });
  await f.execute();
  assert.deepEqual(f.calls, [
    ['admit:parent'], ['runCodex:parent', 'parent'], ['collect:parent', 'parent'], ['reserve:parent', 'parent'],
    ['close:parent', 'parent'], ['commit:parent', 'parent'], ['admit:child'], ['writeFailure:child'],
    ['close:child'], ['commit:child'], ['exit'],
  ]);
});
