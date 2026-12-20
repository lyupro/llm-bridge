/** OW-098 D14: a handoff closes the old order and a fresh order carries the prior run as provenance. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';
import { HEARTBEAT_FILE } from '../../src/home/lib/heartbeat.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { taskFingerprint } from '../../src/home/lib/write-meta.mjs';
import { continuationRefusal, retryRefusal } from '../../src/home/lib/runner/continuation.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { passGate } from '../../src/home/lib/runner/pass-gate.mjs';

const task = 'Finish the ordered work.';
const advisorTask = '## Options\n- one: One option\n- two: Another option\n\n## Paths\n- src/';
const advisor = { agent: 'codex-advisor' };
const grant = (kind, run) => ({ kind, run, reason: 'Finish the ordered work' });
const noRun = orderDiagnosticMessage('run-not-created');

function fixture(t) {
  const root = makeTempTree('handoff-admission-');
  const repoRoot = path.join(root, 'repo');
  t.after(() => removeTempTree(root));

  function run(name, verdict, extra = {}) {
    const dir = path.join(root, name);
    const status = {
      repo: repoRoot, slug: 'old-slug', order_id: 'old', task_hash: taskFingerprint(task),
      state: 'finished', agent: 'codex-scout', phase: 'default', ...extra,
    };
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(status), 'utf8');
    if (verdict !== null) {
      const meta = { status: verdict, agent: status.agent, phase: status.phase, reason: 'Recorded outcome' };
      fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta), 'utf8');
    }
    return dir;
  }

  function gate(kind, name, { orderId = 'old', taskText = task, ...opts } = {}) {
    return passGate({
      opts: { slug: 'new-slug', orderId, agent: 'codex-scout', phase: 'default', continue: true, ...opts },
      taskText, header: { grant: grant(kind, name) }, projectRunsRoot: root, repoRoot, runEnv: { models: {} },
      beforeWait: () => assert.fail('a fresh order or saved replay must not wait'),
    });
  }

  async function refuses(kind, name, expected, options, action = 'grant-decision', exit = EXIT.USAGE) {
    const before = fs.readdirSync(root);
    await assert.rejects(gate(kind, name, options), (error) => {
      assert.equal(error.exitCode, exit);
      assert.match(error.message, expected);
      assert.ok(error.message.includes(noRun));
      assert.equal(error.message.split('\n').at(-1), orderDiagnosticMessage('next-action', { variant: action }));
      return true;
    });
    assert.deepEqual(fs.readdirSync(root), before);
  }

  return { root, run, gate, refuses };
}

for (const [verdict, action] of [['LIMIT', 'limit'], ['UNAVAILABLE', 'unavailable']]) {
  test(`${verdict}: all three grants under the handed-off order are refused`, async (t) => {
    const { run, refuses } = fixture(t);
    run('A', verdict, { order_id: ' old ' });
    for (const [kind, label] of [['continue', '`continue:`'], ['retry', 'Retry'], ['resume', 'Resume']]) {
      await refuses(kind, 'A', new RegExp(
        `${label} is refused: run A ended ${verdict}.*was handed off to the next executor.*Ready grant line: none after ${verdict}`,
      ), undefined, action);
    }
  });

  for (const [kind, parentKey] of [['continue', 'continued_from'], ['retry', 'retry_of'], ['resume', 'resumed_from']]) {
    test(`${verdict}: the last ${kind} child closes the order, and replay still attaches`, async (t) => {
      const { run, gate, refuses } = fixture(t);
      run('A', 'FAIL');
      const child = run('B', verdict, { [parentKey]: 'A' });
      fs.writeFileSync(path.join(child, 'reply.txt'), `${verdict} — saved child verdict\n`, 'utf8');
      for (const newKind of ['continue', 'retry', 'resume']) {
        await refuses(newKind, 'B', /run B ended .*was handed off to the next executor/, undefined, action);
      }
      assert.deepEqual(await gate(kind, 'A'), { exitCode: EXIT[verdict] });
    });
  }

  test(`${verdict}: recommission requires an identical task and the latest run`, async (t) => {
    const { root, run, gate, refuses } = fixture(t);
    run('A', 'FAIL');
    const hash = taskFingerprint(task);
    run('B', verdict, { task_hash: ` ${hash.toUpperCase()} ` });
    const result = await gate('continue', 'B', { orderId: 'new' });
    assert.deepEqual(result.continuationGrant, grant('continue', 'B'));
    assert.deepEqual(result.startedChain, ['A', 'B']);

    await refuses('continue', 'B', /identical task of order “old”/, { orderId: 'new', taskText: 'Changed task.' });
    await refuses('continue', 'A', /not the LAST run/, { orderId: 'new' });
    const candidate = grant('continue', 'B');
    assert.match(continuationRefusal(root, ['A', 'B'], true, 'new', candidate, { agent: 'codex-scout' }), /identical task/);
    assert.equal(continuationRefusal(root, ['A', 'B'], true, 'new', candidate, {
      agent: 'codex-scout',
      taskHash: ` ${hash.toUpperCase()} `,
    }), null);
  });

  test(`${verdict}: a task hash from a different order does not authorize recommission`, async (t) => {
    const { run, refuses } = fixture(t);
    run('A', 'FAIL', { order_id: 'other' });
    run('B', verdict, { task_hash: taskFingerprint('A different task.') });
    await refuses('continue', 'B', /identical task of order “old”/, { orderId: 'new' });
  });

  test(`${verdict}: advisor recommissions scope using the old scope text after advise handed off`, async (t) => {
    const { run, gate, refuses } = fixture(t);
    run('S', 'OK', { ...advisor, phase: 'scope', started_at: '2026-11-22T14:00:00Z', task_hash: taskFingerprint(advisorTask) });
    run('A', verdict, { ...advisor, phase: 'advise', started_at: '2026-11-22T14:01:00Z', continued_from: 'S' });
    const scope = { ...advisor, phase: 'scope', taskText: advisorTask };
    const result = await gate('continue', 'A', { ...scope, orderId: 'new' });
    assert.deepEqual(result.continuationGrant, grant('continue', 'A'));
    assert.deepEqual(result.advisorTask.paths, ['src/']);
    await refuses('continue', 'A', /scope refuses `continue:`/, scope);
    await refuses('continue', 'A', /phase must be 'scope'.*status must be 'OK'/,
      { ...scope, orderId: 'new', phase: 'advise' }, 'grant-decision', EXIT.FAIL);
  });
}

test('cross-order continue refuses an explicit unknown verdict', async (t) => {
  const { run, refuses } = fixture(t);
  run('A', 'UNRECOGNIZED');
  await refuses('continue', 'A', /no recognized verdict \(UNRECOGNIZED\)/, { orderId: 'new' });
});

test('cross-order continue waits for a verdict and for the worker to stop', async (t) => {
  const { run, refuses } = fixture(t);
  run('A', null);
  await refuses('continue', 'A', /previous run .*A has no finished verdict/, { orderId: 'new' });
  const live = run('B', 'FAIL', { pid: process.pid });
  fs.writeFileSync(path.join(live, HEARTBEAT_FILE), `${Date.now()}\n`, 'utf8');
  await refuses('continue', 'B', /previous run .*B has no finished verdict/, { orderId: 'new' });
});

test('a second CAPACITY and a spent continuation still recommission under a new order', async (t) => {
  const { root, run, gate, refuses } = fixture(t);
  run('A', 'CAPACITY');
  run('B', 'CAPACITY', { retry_of: 'A' });
  assert.match(retryRefusal(root, ['A', 'B'], true, 'old', grant('retry', 'B'), () => false), /both stopped by an overloaded model/u);
  assert.deepEqual((await gate('continue', 'B', { orderId: 'new' })).continuationGrant, grant('continue', 'B'));

  run('C', 'FAIL', { continued_from: 'B' });
  await refuses('continue', 'C', /already spent its allowed continuation/);
  assert.deepEqual((await gate('continue', 'C', { orderId: 'new' })).continuationGrant, grant('continue', 'C'));
});

test('a cross-order grant cannot reuse an order id that spent its continuation', async (t) => {
  const { run, refuses } = fixture(t);
  run('A', 'OK', { order_id: 'spent' });
  run('B', 'FAIL', { order_id: 'spent', continued_from: 'A' });
  run('C', 'LIMIT');
  await refuses('continue', 'C', /order “spent” already spent its allowed continuation/, { orderId: 'spent' });
});
