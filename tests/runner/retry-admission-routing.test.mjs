/** OW-098 step 5.7a covers recorded verdict routing. OW-145 refuses unfamiliar verdicts before spending quota. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { retryRefusal } from '../../src/home/lib/runner/continuation.mjs';
import { RECORDED_STATUS_NAMES } from '../../src/home/lib/runner/recorded-statuses.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

test('retry admission preserves the refusal for each recorded verdict and an unknown verdict', (t) => {
  const root = makeTempTree('retry-admission-');
  t.after(() => removeTempTree(root));
  const expected = {
    OK: 'Retry is refused: run OK ended OK. A retry repeats a failed pass; use continue: for the next pass. ' +
      'The run folder was not created; quota was not spent.',
    FAIL: null,
    LIMIT: null,
    UNAVAILABLE: null,
    CAPACITY: null,
    BOGUS: 'Retry is refused: run BOGUS has no recognized verdict ("NEW\\n\\"VERDICT"). Start a new order. ' +
      'The run folder was not created; quota was not spent.',
  };
  const dead = () => false;
  for (const verdict of [...RECORDED_STATUS_NAMES, 'BOGUS']) {
    const dir = path.join(root, verdict);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'status.json'), `${JSON.stringify({ state: 'finished', order_id: 'o' })}\n`, 'utf8');
    const status = verdict === 'BOGUS' ? 'NEW\n"VERDICT' : verdict;
    fs.writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify({ status })}\n`, 'utf8');
    const grant = { run: verdict, reason: 'repeat the same pass' };
    assert.equal(retryRefusal(root, [verdict], true, 'o', grant, dead), expected[verdict], verdict);
  }
});
