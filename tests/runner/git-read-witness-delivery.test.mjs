import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGitReadWitness } from '../../src/home/lib/runner/git-read-witness.mjs';

const token = 'secret-attempt-key';
const cliName = 'review-bridge';
const receipt = { launchId: 'launch-1', digest: 'binding-digest-1', protocolVersion: 7 };
const commit = 'a'.repeat(40);

function witnessFor(target = { kind: 'uncommitted' }) {
  return createGitReadWitness({ token, cliName, grant: { target }, ...receipt });
}

function execution(operation, overrides = {}) {
  const operands = operation === 'show' ? ` --commit ${commit}` : '';
  return {
    type: 'command_execution',
    id: 'item_1',
    command: `${cliName} git-read ${operation} --binding ${token}${operands}`,
    aggregated_output: `${JSON.stringify({ ok: true, operation, output: 'café.txt', receipt })}\n`,
    exit_code: 0,
    status: 'completed',
    ...overrides,
  };
}

function observe(witness, item) {
  witness.observeLine(JSON.stringify({ type: 'item.completed', item }));
}

test('preserves the full command and exact UTF-8 bytes for each required operation', () => {
  const witness = witnessFor();
  const status = execution('status');
  const diff = execution('diff-head');
  diff.command = `pwsh.exe -Command "${diff.command}"`;
  diff.aggregated_output = diff.aggregated_output.replace(/\n$/, '\r\n');
  observe(witness, status);
  observe(witness, diff);

  assert.deepEqual(witness.deliveryEvidence(), {
    turnCompleted: false,
    captureLost: null,
    overflow: false,
    candidates: [['status', status], ['diff-head', diff]].map(([operation, item]) => ({
      operation,
      command: item.command,
      bytes: Buffer.from(item.aggregated_output, 'utf8'),
      exitCode: 0,
      status: 'completed',
    })),
  });
});

test('excludes refused commands from delivery candidates', () => {
  const witness = witnessFor({ kind: 'commit', commit });
  const show = execution('show');
  const wrongReceipt = show.aggregated_output.replace(receipt.digest, 'other-digest');
  observe(witness, { ...show, command: show.command.replace(token, 'other-key') });
  observe(witness, { ...show, command: show.command.replace(commit, 'b'.repeat(40)) });
  observe(witness, { ...show, exit_code: 1 });
  observe(witness, { ...show, aggregated_output: wrongReceipt });
  witness.noteCaptureLoss('dropped-line');
  observe(witness, show);

  assert.deepEqual(witness.summary().uncredited.map(({ refused }) => refused), [
    'foreign-key', 'wrong-commit', 'exit-status', 'receipt-mismatch', 'capture-lost',
  ]);
  assert.deepEqual(witness.deliveryEvidence().candidates, []);
});

test('keeps duplicate delivery candidates and only the first public credit', () => {
  const witness = witnessFor();
  observe(witness, execution('status'));
  observe(witness, execution('status', { id: 'item_2' }));

  assert.deepEqual(witness.summary().credited.map(({ item_id }) => item_id), ['item_1']);
  assert.deepEqual(witness.deliveryEvidence().candidates.map(({ operation }) => operation), ['status', 'status']);
});

test('bounds candidates per operation and signals overflow on the ninth success', () => {
  const witness = witnessFor();
  for (let index = 0; index < 8; index++) {
    observe(witness, execution('status', { id: `item_${index}` }));
  }
  assert.equal(witness.deliveryEvidence().overflow, false);

  observe(witness, execution('status', { id: 'item_8' }));
  observe(witness, execution('diff-head'));

  const { overflow, candidates } = witness.deliveryEvidence();
  assert.equal(overflow, true);
  assert.deepEqual(candidates.map(({ operation }) => operation), [...Array(8).fill('status'), 'diff-head']);
});

test('tracks turn completion independently of capture loss', () => {
  const witness = witnessFor();
  observe(witness, execution('status'));
  assert.equal(witness.deliveryEvidence().turnCompleted, false);
  witness.observeLine('{"type":"turn.completed"}');
  assert.equal(witness.deliveryEvidence().turnCompleted, true);
  witness.noteCaptureLoss('dropped-line');

  const { turnCompleted, captureLost, candidates } = witness.deliveryEvidence();
  assert.equal(turnCompleted, true);
  assert.equal(captureLost, 'dropped-line');
  assert.equal(candidates.length, 1);
});

test('keeps evidence out of the public summary and isolates it from caller edits', () => {
  const witness = witnessFor();
  const item = execution('status');
  observe(witness, item);
  const before = JSON.stringify(witness.summary());
  const evidence = witness.deliveryEvidence();
  const published = JSON.stringify(witness.summary());
  assert.equal(published, before);
  assert.equal(published.includes(token), false);
  assert.equal(published.includes('café.txt'), false);

  const [candidate] = evidence.candidates;
  candidate.command = 'changed';
  candidate.bytes.fill(0);
  evidence.candidates.length = 0;
  evidence.turnCompleted = true;

  assert.deepEqual(witness.deliveryEvidence(), {
    turnCompleted: false,
    captureLost: null,
    overflow: false,
    candidates: [{
      operation: 'status',
      command: item.command,
      bytes: Buffer.from(item.aggregated_output, 'utf8'),
      exitCode: 0,
      status: 'completed',
    }],
  });
});
