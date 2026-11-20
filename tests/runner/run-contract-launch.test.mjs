/** Pins OW-098 D5 so the first exit, repeat exit, and receipt identity can be documented from observed behavior. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runnerReceipt } from '../../src/home/lib/dispatcher-order.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { exitCodeFor } from '../../src/home/lib/write-meta.mjs';
import { receiptForms, runContractFixture } from './run-contract-fixtures.mjs';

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

  const launchForms = receiptForms(first.stdout, values);
  const attachForms = receiptForms(repeat.stdout, values);
  assert.equal(launchForms.length, 3);
  assert.equal(attachForms.length, 2);
  for (const forms of [launchForms, attachForms]) {
    assert.equal(runnerReceipt(forms.join('\n')), '<run-dir>');
    assert.ok(forms[0].includes('<order-id>'));
    for (const value of Object.values(values)) {
      assert.ok(forms.every((line) => !line.includes(String(value))), `receipt leaked ${value}`);
    }
  }
  for (const placeholder of ['<agent>', '<slug>', '<worker-pid>']) {
    assert.ok(launchForms.some((line) => line.includes(placeholder)), `launch is missing ${placeholder}`);
  }
  assert.ok(attachForms.every((line) => line.includes('<started>')));
});
