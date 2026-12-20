import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { prepareVerdict, publishVerdict } from '../../src/home/lib/write-meta.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';
import { buildResult, makeRun } from './test-fixtures.mjs';

const agent = 'codex-review';
const result = { verdict: 'approve', summary: 'Résumé.', findings: [], next_steps: [] };

function fixture(t) {
  const runDir = makeTempTree('answer-digest-');
  t.after(() => removeTempTree(runDir));
  return { runDir, answer: path.join(runDir, 'review.json') };
}

test('the verdict hashes and parses the one answer buffer it read, including BOM and whitespace', async (t) => {
  const { runDir, answer } = fixture(t);
  const bytes = Buffer.from(`\uFEFF  ${JSON.stringify(result)} \r\n`, 'utf8');
  fs.writeFileSync(answer, bytes);
  const read = fs.readFileSync;
  let answerReads = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === answer) {
      answerReads += 1;
      assert.deepEqual(args, []);
    }
    return read(file, ...args);
  });

  const prepared = await prepareVerdict(runDir, agent, 0, {});
  fs.writeFileSync(answer, JSON.stringify({ ...result, verdict: 'request-changes', summary: 'Edited.' }), 'utf8');
  const { meta, reply } = publishVerdict(prepared);
  assert.equal(meta.status, 'OK', meta.reason);
  assert.equal(answerReads, 1);
  assert.equal(meta.answer_sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(JSON.parse(read(path.join(runDir, 'meta.json'), 'utf8')).answer_sha256, meta.answer_sha256);
  assert.match(read(path.join(runDir, 'report.md'), 'utf8'), /^> Résumé\.$/m);
  assert.match(reply, /^OK — verdict approve/);
});

test('an OK build does not attest its answer', async () => {
  const runDir = makeRun({ result: buildResult([]) });
  const { meta } = publishVerdict(await prepareVerdict(runDir, 'codex-build', 0, {}));
  assert.equal(meta.status, 'OK', meta.reason);
  assert.equal(Object.hasOwn(meta, 'answer_sha256'), false);
});

for (const [label, makeAnswer] of [
  ['absent', () => {}],
  ['broken JSON', (file) => fs.writeFileSync(file, '{', 'utf8')],
  ['unreadable', (file) => fs.mkdirSync(file)],
]) {
  test(`a ${label} answer keeps the existing empty-answer verdict`, async (t) => {
    const { runDir, answer } = fixture(t);
    makeAnswer(answer);
    const prepared = await prepareVerdict(runDir, agent, 0, {});
    const { meta } = publishVerdict(prepared);
    assert.equal(meta.status, 'FAIL');
    assert.equal(meta.result_ok, false);
    assert.equal(Object.hasOwn(meta, 'answer_sha256'), false);
  });
}
