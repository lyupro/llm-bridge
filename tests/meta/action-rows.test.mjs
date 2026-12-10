/** OW-075 A2: dispatchers must see exactly one registry-owned next step as the third row. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { collect, renderReply } from '../../src/home/lib/write-meta.mjs';
import { failActionVariant, failReply, limitReply, unavailableReply, postRunActionVariant } from '../../src/home/lib/meta/reply.mjs';
import { unavailableRows } from '../../src/home/lib/meta/unavailable-rows.mjs';
import { buildResult, COMPLETED_COMMAND, makeRun } from './test-fixtures.mjs';

function assertAction(rows, variant) {
  const expected = orderDiagnosticMessage('next-action', { variant });
  assert.deepEqual(rows.filter((row) => row.startsWith('Action:')), [expected]);
  assert.equal(rows[2], expected);
}

for (const [status, result_ok, variant, situation, reason_rule] of [
  ['CAPACITY', false, 'capacity'], ['LIMIT', false, 'limit'],
  ['UNAVAILABLE', false, 'unavailable'], ['OK', true, null],
  ['FAIL', true, 'fail-build-encoding', undefined, 'build-encoding-corrupted'],
  ['FAIL', false, 'fail-no-result', undefined, 'build-encoding-corrupted'],
  ['FAIL', true, 'fail-build-write-refusal', undefined, 'build-scope-write-refused'],
  ['FAIL', false, 'fail-build-write-refusal', undefined, 'build-scope-write-refused'],
  ['FAIL', true, 'fail-result', undefined, 'another-rule'],
  ...[undefined, null, 0, '', false, true, 1, 'filled'].map((value) =>
    ['FAIL', value, value ? 'fail-result' : 'fail-no-result']),
  ...[undefined, null, 0, '', false, true, 1, 'filled'].map((value) =>
    ['FAIL', value, value ? 'fail-result' : 'fail-output-limit', { kind: 'output-limit' }]),
]) {
  test(`post-run Action variant for ${status} with result_ok=${JSON.stringify(result_ok)}, situation=${situation?.kind}`, () => {
    const meta = { status, result_ok, situation, reason_rule };
    assert.equal(postRunActionVariant(meta), variant);
    if (status === 'FAIL') assert.equal(failActionVariant(meta), variant);
  });
}

test('post-run Action variant is null when no status was recorded', () => {
  assert.equal(postRunActionVariant({}), null);
  assert.equal(postRunActionVariant({ status: null }), null);
});

for (const status of ['PENDING', 'ok', '__proto__']) {
  test(`post-run Action rejects unknown status ${status}`, () => {
    assert.throws(() => postRunActionVariant({ status }), /unknown run status/);
  });
}

for (const agent of ['codex-build', 'codex-scout', 'codex-review', 'codex-advisor']) {
  for (const [variant, render, result_ok, situation] of [
    ['limit', limitReply, false],
    ['unavailable', unavailableReply, false],
    ['fail-result', failReply, true],
    ['fail-no-result', failReply, false],
    ['fail-output-limit', failReply, false, { kind: 'output-limit' }],
    ['fail-result', failReply, true, { kind: 'output-limit' }],
    ['fail-no-result', failReply, false, { kind: 'unknown' }],
  ]) {
    test(`${agent} ${variant} (${situation?.kind}) has exactly one registry Action as its third row`, async () => {
      const dir = makeRun();
      const observed = (await collect(dir, agent, 1)).meta;
      const meta = {
        ...observed,
        reason: 'post-run non-OK', events_bytes: 0, stderr_bytes: 0, exit: 1, result_ok,
        status: variant.startsWith('fail-') ? 'FAIL' : undefined,
        situation: situation ? { ...observed.situation, ...situation } : undefined,
      };
      const rows = render({ agent, runDir: dir, resultPath: path.join(dir, 'result.json') }, meta);
      assertAction(rows, variant);
      if (render === failReply) {
        assert.equal(failActionVariant(meta), variant);
        assert.equal(postRunActionVariant(meta), variant);
      }
      assert.match(rows[1], variant.startsWith('fail-') ? /^Artifacts: / : /^Signal: /);
      assert.equal(rows.some((row) => row.startsWith('Worktree: ')), agent === 'codex-build');
      assert.equal(rows.at(-1), `Log: llm-bridge read ${dir}`);
    });
  }
}

test('shared UNAVAILABLE rows place exactly one registry Action between signal and operator check', () => {
  const rows = unavailableRows('Not logged in');
  assertAction(rows, 'unavailable');
  assert.equal(rows[1], 'Signal: Not logged in');
  assert.equal(rows[3], 'Operator check: codex --version; codex login status (sign in with codex login)');
  assert.equal(rows.length, 4);
});

test('a review with unproven Git evidence renders exactly one specific third-row Action', async () => {
  const dir = makeRun({ file: 'review.json', result: { verdict: 'approve', findings: [] } });
  const { meta, reply } = await collect(dir, 'codex-review', 0);
  assert.equal(meta.status, 'FAIL');
  assert.equal(meta.reason_rule, 'git-evidence-unavailable');
  assertAction(reply.split('\n'), 'fail-review-git-evidence');
  assert.equal(renderReply(dir, 'codex-review', meta), reply);
  // The shared selector reads the agent recorded in meta.json, so every producer agrees.
  assert.equal(failActionVariant(meta), 'fail-review-git-evidence');
  assert.equal(failActionVariant({ ...meta, agent: 'codex-build' }), 'fail-result');
});

for (const result_ok of [undefined, null, 0, '', 1, 'filled']) {
  test(`FAIL chooses its Action by result_ok truthiness (${JSON.stringify(result_ok)})`, () => {
    const dir = makeRun();
    const meta = { reason: 'legacy or non-boolean result', events_bytes: 0, stderr_bytes: 0, exit: 1 };
    if (result_ok !== undefined) meta.result_ok = result_ok;
    const rows = failReply({ agent: 'codex-build', runDir: dir, resultPath: path.join(dir, 'result.json') }, meta);
    assertAction(rows, result_ok ? 'fail-result' : 'fail-no-result');
    assert.equal(rows[3], 'Worktree: no new changes');
    assert.equal(rows.at(-1), `Log: llm-bridge read ${dir}`);
    assert.equal(rows.length, 5);
  });
}

for (const [status, variant, options] of [
  ['LIMIT', 'limit', { events: [{ type: 'error', message: 'quota exhausted' }] }],
  ['UNAVAILABLE', 'unavailable', { events: [{ type: 'turn.failed', error: { message:
    'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header' } }] }],
  ['FAIL', 'fail-result', {
    events: [{ type: 'thread.started', thread_id: 'action-result' }, COMPLETED_COMMAND],
    result: buildResult([], { verify_passed: false }),
  }],
  ['FAIL', 'fail-no-result', { events: [], stderr: 'panic: failed before result\n' }],
  ['FAIL', 'fail-build-write-refusal-unmeasured', {
    status: { repo: 'C:\\repo' },
    scope: 'src/**',
    events: [{ type: 'thread.started', thread_id: 'action-refusal' }, COMPLETED_COMMAND],
    stderr: 'Failed to write file C:\\repo\\src\\blocked.mjs\n',
  }],
]) {
  test(`collected ${status} (${variant}) preserves exactly one third-row registry Action`, async () => {
    const dir = makeRun({ args: ['exec', '--json'], ...options });
    const { meta, reply } = await collect(dir, 'codex-build', 1, {
      measureWriteRefusal: async () => ({
        raw: { status: 'not-measured', reason: 'timeout' },
        classification: { level: 'not-measured', reason: 'timeout', folders: [] },
      }),
    });
    assert.equal(meta.status, status);
    const rows = reply.split('\n');
    assertAction(rows, variant);
    if (variant === 'fail-build-write-refusal-unmeasured') {
      assert.equal(postRunActionVariant(meta), variant);
      assert.deepEqual(rows.slice(3, 5), ['Worktree: no new changes', 'Folder check: not measured (timeout)']);
    }
  });
}
