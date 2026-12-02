/** Checks the live attach print sequence against the installed codex-build example as required by OW-098 D8. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { REPLY_EXAMPLES } from '../../src/home/lib/reply-example.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { installedExample } from '../agent-reply-examples-fixtures.mjs';
import { attaching, fixture, order, run, running } from './attach-fixtures.mjs';

test('a live codex-build attach prints the installed Correct block', async (t) => {
  const file = 'src/claude/agents/codex-build.md';
  const example = installedExample(file);
  const verdict = example.split('\n').slice(2).join('\n');
  const runsRoot = fixture(t);
  const repo = path.join(runsRoot, 'repo');
  const status = running(repo);
  const dir = run(runsRoot, '2026-08-04_090000_async-start', status);
  const answering = setTimeout(() => {
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ status: 'OK' }), 'utf8');
    fs.writeFileSync(path.join(dir, 'reply.txt'), `${verdict}\n`, 'utf8');
  }, 50);
  t.after(() => clearTimeout(answering));

  const { code, lines } = await attaching(order(runsRoot, repo));
  assert.equal(code, EXIT.OK);

  const { runDir, orderId, startedAt } = REPLY_EXAMPLES['codex-build'];
  const stdout = lines.map((line) => `${line}\n`).join('')
    .replaceAll(dir, () => runDir)
    .replaceAll(status.order_id, () => orderId)
    .replaceAll(status.started_at, () => startedAt);
  const actualLines = stdout.split('\n');
  const expectedLines = `${example}\n`.split('\n');
  for (let i = 0; i < Math.max(actualLines.length, expectedLines.length); i++) {
    assert.equal(actualLines[i], expectedLines[i],
      `${file} line ${i + 1}: expected ${JSON.stringify(expectedLines[i])}, got ${JSON.stringify(actualLines[i])}`);
  }
});
