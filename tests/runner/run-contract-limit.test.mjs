/** Pins OW-098 D5 so only a recorded Codex quota failure yields LIMIT on repeat. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runnerReceipt } from '../../src/home/lib/dispatcher-order.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { exitCodeFor } from '../../src/home/lib/write-meta.mjs';
import { runContractFixture } from './run-contract-fixtures.mjs';

const capacityFailure = fs.readFileSync(
  new URL('../meta/fixtures/codex-0.160-model-capacity.events.jsonl', import.meta.url),
  'utf8',
).trim().split(/\r?\n/).map((line) => JSON.parse(line)).find((event) => event.type === 'turn.failed');

const cases = [
  {
    name: 'large usage without a transport error',
    events: [
      { type: 'turn.started' },
      { type: 'turn.completed', usage: { input_tokens: 900_000, output_tokens: 50_000 } },
      { type: 'turn.started' },
      { type: 'turn.completed', usage: { input_tokens: 800_000, output_tokens: 40_000 } },
    ],
    exitCode: EXIT.OK,
    excludedStatuses: ['LIMIT', 'CAPACITY'],
  },
  {
    // OW-098 D5 (src/home/lib/meta/verdict.mjs:247-250): quoted diagnostics on a failed run with no result or transport error once triggered a false LIMIT.
    name: 'rate limit and quota quoted in diagnostic text of a failed run',
    events: [
      { type: 'turn.started' },
      { type: 'item.completed', item: { type: 'agent_message', text: 'The docs mention "rate limit" and "quota".' } },
      { type: 'turn.completed' },
    ],
    stderr: 'The docs mention "rate limit" and "quota".\n',
    exitCode: EXIT.FAIL,
    expectedStatus: 'FAIL',
  },
  {
    name: 'quota failure',
    events: [{ type: 'turn.failed', error: { status: 429 } }],
    exitCode: EXIT.FAIL,
    expectedStatus: 'LIMIT',
  },
  {
    name: 'capacity failure',
    events: [capacityFailure],
    exitCode: EXIT.FAIL,
    expectedStatus: 'CAPACITY',
  },
];

for (const { name, events, stderr, exitCode, expectedStatus, excludedStatuses = [] } of cases) {
  test(`the first call exits OK before the verdict for ${name}`, async (t) => {
    const fixture = runContractFixture(t);
    const first = fixture.invoke();
    assert.equal(first.code, EXIT.OK, first.stderr || first.stdout);
    const [runDir] = fixture.workerStarts();
    assert.ok(runDir, 'the first call started the worker');
    assert.match(first.stdout, /^RUN=/m);
    assert.equal(runnerReceipt(first.stdout), runDir);
    const metaPath = path.join(runDir, 'meta.json');
    assert.equal(fs.existsSync(metaPath), false);

    const { meta } = await fixture.releaseWithArtifacts({
      eventLines: events.map((event) => JSON.stringify(event)),
      stderr,
      exitCode,
    });
    for (const status of excludedStatuses) assert.notEqual(meta.status, status);
    const status = expectedStatus ?? meta.status;
    assert.equal(JSON.parse(fs.readFileSync(metaPath, 'utf8')).status, status);

    const repeat = fixture.invoke();
    assert.match(repeat.stdout, /^ATTACH=/m);
    assert.equal(runnerReceipt(repeat.stdout), runDir);
    assert.equal(repeat.code, exitCodeFor(status), repeat.stderr || repeat.stdout);
    assert.deepEqual(fixture.workerStarts(), [runDir]);
    await assert.rejects(() => fixture.releaseWithArtifacts({ eventLines: [], exitCode }), /held worker/);
  });
}
