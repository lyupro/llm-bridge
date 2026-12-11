/** Pins OW-098 D5 so the first exit, repeat exit, and receipt identity can be documented from observed behavior. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runnerReceipt } from '../../src/home/lib/dispatcher-order.mjs';
import { receiptRunId } from '../../src/home/lib/run-receipts.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { exitCodeFor } from '../../src/home/lib/write-meta.mjs';
import { runContractFixture } from './run-contract-fixtures.mjs';

test('the first call exits zero while its worker is held and an identical repeat returns the saved failure', (t) => {
  const fixture = runContractFixture(t);
  const first = fixture.invoke();
  assert.equal(first.code, EXIT.OK, first.stderr || first.stdout);
  const [runDir] = fixture.workerStarts();
  assert.ok(runDir, 'the first call started the worker');
  assert.match(first.stdout, /^RUN=/m);
  assert.equal(runnerReceipt(first.stdout), runDir);

  // OW-098 D5 requires evidence that the zero exit preceded the verdict, even for a fast worker.
  assert.equal(fixture.released, false, 'the worker is still held when the first call exits');
  const meta = path.join(runDir, 'meta.json');
  assert.equal(fs.existsSync(meta), false);
  const values = fixture.receiptValues(runDir);

  fixture.releaseFailure();
  assert.equal(JSON.parse(fs.readFileSync(meta, 'utf8')).status, 'FAIL');
  const repeat = fixture.invoke();
  assert.equal(repeat.code, exitCodeFor('FAIL'), repeat.stderr || repeat.stdout);
  assert.match(repeat.stdout, /^ATTACH=/m);
  assert.equal(runnerReceipt(repeat.stdout), runDir);
  assert.deepEqual(fixture.workerStarts(), [runDir]);

  const { orderId, started, workerPid, agent, slug } = values;
  const { runId } = JSON.parse(fs.readFileSync(path.join(runDir, RUN_ID_FILE), 'utf8'));
  const runName = path.basename(runDir);
  assert.equal(first.stdout, `RUN=${runDir} order-id=${orderId} run-id=${runId}
STARTED agent=${agent} slug=${slug} order-id=${orderId} worker-pid=${workerPid}
To get the verdict, repeat the identical command with the same \`order id:\`; it will attach to this run and will not start a second run.
`);
  assert.equal(repeat.stdout, `ATTACH=${runDir} order-id=${orderId} started=${started} run-id=${runId}
This is the answer of the previous run started at ${started}; no new work was started.
FAIL — fixture worker completed
Ready grant line: continue: ${runName} — reason not recorded. Ready retry line: retry: ${runName} — reason not recorded (repeats that pass under order ${orderId}).
`);
  assert.equal(receiptRunId(first.stdout.split(/\r?\n/, 1)[0]), runId);
  assert.equal(receiptRunId(repeat.stdout.split(/\r?\n/, 1)[0]), runId);
});
