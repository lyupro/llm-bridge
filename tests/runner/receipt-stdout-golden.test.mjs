/** Freezes the runner's complete receipt and notice stdout before print sites move, as required by OW-098 D6. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { exitCodeFor } from '../../src/home/lib/write-meta.mjs';
import { attaching, fixture, order, run, running } from './attach-fixtures.mjs';
import { runContractFixture } from './run-contract-fixtures.mjs';

function loggedStdout(lines) {
  return lines.map((line) => `${line}\n`).join('');
}

test('launch prints the run receipt and repeat hint while the worker is held', (t) => {
  const contract = runContractFixture(t);
  const { code, stdout, stderr } = contract.invoke();
  assert.equal(code, EXIT.OK, stderr || stdout);
  const [runDir] = contract.workerStarts();
  assert.ok(runDir, 'the worker was started');
  assert.equal(fs.existsSync(path.join(runDir, 'meta.json')), false);
  const { orderId, agent, slug, workerPid } = contract.receiptValues(runDir);

  assert.equal(stdout, `RUN=${runDir} order-id=${orderId}
STARTED agent=${agent} slug=${slug} order-id=${orderId} worker-pid=${workerPid}
To get the verdict, repeat the identical command with the same \`order id:\`; it will attach to this run and will not start a second run.
`);
});

test('a repeat prints the saved failure and its provenance', (t) => {
  const contract = runContractFixture(t);
  const first = contract.invoke();
  assert.equal(first.code, EXIT.OK, first.stderr || first.stdout);
  const [runDir] = contract.workerStarts();
  assert.ok(runDir, 'the worker was started');
  const { orderId, started } = contract.receiptValues(runDir);
  const runName = path.basename(runDir);
  contract.releaseFailure();

  const { code, stdout, stderr } = contract.invoke();
  assert.equal(code, exitCodeFor('FAIL'), stderr || stdout);
  assert.equal(stdout, `ATTACH=${runDir} order-id=${orderId} started=${started}
This is the answer of the previous run started at ${started}; no new work was started.
FAIL — fixture worker completed
Ready grant line: continue: ${runName} — reason not recorded. Ready retry line: retry: ${runName} — reason not recorded (repeats that pass under order ${orderId}).
`);
});

test('a live repeat prints the waiting notice followed by the eventual reply', async (t) => {
  const runsRoot = fixture(t);
  const repo = path.join(runsRoot, 'repo');
  const status = running(repo);
  const dir = run(runsRoot, '2026-08-04_090000_async-start', status);
  const answering = setTimeout(() => {
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ status: 'OK' }), 'utf8');
    fs.writeFileSync(path.join(dir, 'reply.txt'), 'OK — arrived later\n', 'utf8');
  }, 50);
  t.after(() => clearTimeout(answering));

  const { code, lines } = await attaching(order(runsRoot, repo));
  assert.equal(code, EXIT.OK);
  const { order_id: orderId, started_at: startedAt } = status;
  assert.equal(loggedStdout(lines), `ATTACH=${dir} order-id=${orderId} started=${startedAt}
Attached to the run already in progress since ${startedAt}; no new work was started, and this invocation is waiting for its verdict.
OK — arrived later
`);
});

test('--no-wait prints the live run receipt, elapsed time and Action row', async (t) => {
  const runsRoot = fixture(t);
  const repo = path.join(runsRoot, 'repo');
  const now = Date.now();
  const startedAt = new Date(now - 65_000).toISOString();
  const status = running(repo, { started_at: startedAt });
  const dir = run(runsRoot, '2026-08-04_090000_async-start', status, { heartbeat: `${now}\n` });
  const clock = t.mock.method(Date, 'now', () => now);

  const { code, lines } = await attaching(order(runsRoot, repo, { noWait: true }))
    .finally(() => clock.mock.restore());
  assert.equal(code, EXIT.PENDING);
  assert.equal(loggedStdout(lines), `ATTACH=${dir} order-id=${status.order_id} started=${startedAt}
Run is still in progress; elapsed 1m 5s.
Action: the run is still working and nothing new was started; repeat the same call without --no-wait to wait for its verdict; never start the order again under another id
`);
});

test('--no-wait prints the missing run notice and Action row', async (t) => {
  const runsRoot = fixture(t);
  const repo = path.join(runsRoot, 'repo');
  const args = order(runsRoot, repo, { noWait: true });

  const { code, lines } = await attaching(args);
  assert.equal(code, EXIT.PENDING);
  assert.equal(loggedStdout(lines), `No run exists for order id "${args.orderId}"; --no-wait never starts a new run.
Action: no run exists for this order and --no-wait never starts one; call again without --no-wait to start it
`);
});
