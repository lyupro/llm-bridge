import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { reviewGitProofGap } from '../../src/home/lib/meta/review-git-proof.mjs';
import { createGitReadWitness } from '../../src/home/lib/runner/git-read-witness.mjs';
import { reviewLoopbackProof } from '../../src/home/lib/runner/review-loopback-proof.mjs';

const token = 'private-attempt-key';
const cliName = 'review-bridge';
const commit = 'a'.repeat(40);
const receipt = { launchId: 'private-launch', digest: 'private-digest', protocolVersion: 7 };
const output = 'private café output';
const wrapper = 'Chunk ID: private-header\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\n';

function fixture(target, operations) {
  const grant = { target };
  const witness = createGitReadWitness({ grant, cliName, token, ...receipt });
  const calls = [];
  const items = [];
  for (const operation of operations) {
    const operands = operation === 'show' ? ` --commit ${commit}` : '';
    const command = `${cliName} git-read ${operation} --binding ${token}${operands}`;
    const aggregated_output = `${JSON.stringify({ ok: true, operation, output, receipt })}\n`;
    witness.observeLine(JSON.stringify({ type: 'item.completed', item: {
      type: 'command_execution', id: `private-item-${operation}`, command, aggregated_output,
      status: 'completed', exit_code: 0,
    } }));
    const callId = `private-call-${operation}`;
    calls.push({ callId, name: 'exec_command', args: { cmd: command } });
    items.push({ callId, shape: 'string', bytes: Buffer.from(wrapper + aggregated_output, 'utf8') });
  }
  witness.observeLine('{"type":"turn.completed"}');

  const decoded = { ok: true, reason: null };
  const observations = [
    { seq: 1, phase: 'request', decoded, calls, items: [] },
    { seq: 2, phase: 'request', decoded, calls: [], items },
    { seq: 2, phase: 'response', upstreamStatus: 200, completed: true },
  ];
  return { grant, cliName, token, observations, evidence: witness.deliveryEvidence(), codexExit: 0, timedOut: false };
}

function review(input, cause) {
  const result = reviewLoopbackProof(input);
  const gap = reviewGitProofGap(result.proof);
  assert.notEqual(gap, null, 'W3c proofs must never pass the reader');
  assert.deepEqual(gap, { key: 'git-evidence-unavailable', reason: `git-evidence-unavailable: ${cause}` });
  return result;
}

const uncommitted = () => fixture({ kind: 'uncommitted' }, ['status', 'diff-head']);
const committed = () => fixture({ kind: 'commit', commit }, ['show']);

test('joins status and diff-head in grant order while the proof never passes the reader', () => {
  const input = uncommitted();
  const { calls } = input.observations[0];
  calls[0].args.cmd = `  ${calls[0].args.cmd}  `;
  calls[1].args.cmd = calls[1].args.cmd.split(' ');
  calls.reverse();
  const result = review(input, 'delivery unverified for status, diff-head');
  assert.deepEqual(result, {
    outcome: 'pass', reason: 'direct-result-joined', proof: {
      version: 2, required: ['status', 'diff-head'], missing: [], capture_lost: null, delivery: 'unverified',
      delivered: input.evidence.candidates.map(({ operation, bytes }) => ({
        operation, output_bytes: bytes.length, output_sha256: createHash('sha256').update(bytes).digest('hex'),
      })),
    },
  });
  const published = JSON.stringify(result.proof);
  for (const secret of [token, output, 'private-call-', 'private-item-', 'private-header', receipt.launchId]) {
    assert.ok(!published.includes(secret));
  }
});

for (const [kind, operation] of [['commit', 'show'], ['base', 'diff-base']]) {
  test(`joins the ${kind} grant's ${operation} call`, () => {
    const input = fixture({ kind, commit }, [operation]);
    const { args } = input.observations[0].calls[0];
    args.cmd = `pwsh.exe -Command "${args.cmd}"`;
    const { proof, outcome } = review(input, `delivery unverified for ${operation}`);
    assert.equal(outcome, 'pass');
    assert.deepEqual(proof.required, [operation]);
    assert.deepEqual(proof.delivered.map((entry) => entry.operation), [operation]);
  });
}

test('keeps the other delivery when the outbound result for status is missing', () => {
  const input = uncommitted();
  input.observations[1].items.shift();
  const { proof, outcome, reason } = review(input, 'delivery unverified for status, diff-head');
  assert.deepEqual([outcome, reason], ['fail', 'result-missing']);
  assert.deepEqual(proof.missing, []);
  assert.deepEqual(proof.delivered.map(({ operation }) => operation), ['diff-head']);
});

for (const [label, changeCall] of [
  ['foreign key', (call) => { call.args.cmd = call.args.cmd.replace(token, 'other-key'); }],
  ['wrong commit', (call) => { call.args.cmd = call.args.cmd.replace(commit, 'b'.repeat(40)); }],
  ['script', (call) => { call.args.cmd = `run-review.ps1 ${call.args.cmd}`; }],
  ['nested exec', (call) => { call.name = 'exec'; }],
  ['non-command argument', (call) => { call.args.cmd = { command: call.args.cmd }; }],
]) {
  test(`refuses a ${label} call even with matching result bytes`, () => {
    const input = committed();
    changeCall(input.observations[0].calls[0]);
    const { proof, outcome, reason } = review(input, 'delivery unverified for show');
    assert.deepEqual([outcome, reason], ['fail', 'direct-call-missing']);
    assert.deepEqual(proof.delivered, []);
  });
}

test('reports ambiguous witnesses while retaining an independent delivery', () => {
  const input = uncommitted();
  input.evidence.candidates.push({ ...input.evidence.candidates[0] });
  const { proof, outcome, reason } = review(input, 'delivery unverified for status, diff-head');
  assert.deepEqual([outcome, reason], ['inconclusive', 'ambiguous-witnesses']);
  assert.deepEqual(proof.delivered.map(({ operation }) => operation), ['diff-head']);
});

for (const override of [{ status: 'failed' }, { exitCode: 1 }]) {
  test(`requires a completed, zero-exit witness (${JSON.stringify(override)})`, () => {
    const input = committed();
    Object.assign(input.evidence.candidates[0], override);
    const { proof, outcome, reason } = review(input, 'delivery unverified for show');
    assert.deepEqual([outcome, reason], ['fail', 'witness-missing']);
    assert.deepEqual(proof.missing, []);
    assert.deepEqual(proof.delivered, []);
  });
}

test('marks an operation missing when there are no candidates for it', () => {
  const input = uncommitted();
  input.evidence.candidates.shift();
  const { proof, outcome, reason } = review(input, 'unproven status');
  assert.deepEqual([outcome, reason], ['fail', 'witness-missing']);
  assert.deepEqual(proof.missing, ['status']);
});

test('marks every operation missing when the attempt witness overflowed', () => {
  const input = uncommitted();
  input.evidence.overflow = true;
  const { proof, outcome } = review(input, 'unproven status, diff-head');
  assert.equal(outcome, 'pass');
  assert.deepEqual(proof.missing, ['status', 'diff-head']);
  assert.deepEqual(proof.delivered.map(({ operation }) => operation), ['status', 'diff-head']);
});

test('preserves the reader’s capture-loss precedence after a successful join', () => {
  const input = uncommitted();
  input.evidence.captureLost = 'dropped-line';
  const { proof, outcome } = review(input, 'capture lost (dropped-line). Unproven status, diff-head');
  assert.equal(outcome, 'pass');
  assert.equal(proof.capture_lost, 'dropped-line');
});

for (const [reason, changeInput] of [
  ['turn-incomplete', (input) => { input.evidence.turnCompleted = false; }],
  ['codex-exit', (input) => { input.codexExit = 1; }],
  ['timeout', (input) => { input.timedOut = true; }],
]) {
  test(`forwards attempt state for the judge's ${reason} precheck`, () => {
    const input = committed();
    changeInput(input);
    const { proof, outcome, reason: actual } = review(input, 'delivery unverified for show');
    assert.deepEqual([outcome, actual], ['fail', reason]);
    assert.deepEqual(proof.delivered, []);
  });
}

test('returns no proof and skips judging for absent or invalid grants', () => {
  for (const grant of [null, {}, { target: { kind: 'commit', commit: 'invalid' } }]) {
    assert.deepEqual(review({ grant }, 'no runner evidence'), { proof: null, outcome: 'fail', reason: 'no-grant' });
  }
});
