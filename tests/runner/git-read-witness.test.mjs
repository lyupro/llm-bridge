import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  createGitReadWitness,
  GIT_READ_WITNESS_VERSION,
  requiredGitReadOperations,
} from '../../src/home/lib/runner/git-read-witness.mjs';

const token = 'secret-attempt-key_123';
const cliName = 'review-bridge';
const receipt = { launchId: 'launch-1', digest: 'binding-digest-1', protocolVersion: 7 };
const uncommitted = { target: { kind: 'uncommitted' } };
const commit = 'a'.repeat(40);
const pinned = { target: { kind: 'commit', commit } };
const base = { target: { kind: 'base', commit } };
const status = commandFor('status');

function commandFor(operation) {
  return `${cliName} git-read ${operation} --binding ${token}`;
}

function responseFor(operation, fields = {}) {
  return JSON.stringify({ ok: true, operation, output: '', receipt, ...fields });
}

function eventLine(item = {}, type = 'item.completed') {
  return JSON.stringify({
    type,
    item: {
      type: 'command_execution',
      id: 'item_1',
      command: status,
      status: 'completed',
      exit_code: 0,
      aggregated_output: responseFor('status'),
      ...item,
    },
  });
}

function witnessFor(grant = uncommitted) {
  return createGitReadWitness({ token, cliName, grant, ...receipt });
}

test('derives mandatory operations from each frozen target', () => {
  assert.deepEqual(requiredGitReadOperations(uncommitted), [{ operation: 'status' }, { operation: 'diff-head' }]);
  assert.deepEqual(requiredGitReadOperations(base), [{ operation: 'diff-base' }]);
  assert.deepEqual(requiredGitReadOperations(pinned), [{ operation: 'show', commit }]);
  const sha256Commit = 'b'.repeat(64);
  assert.deepEqual(requiredGitReadOperations({ target: { kind: 'commit', commit: sha256Commit } }), [
    { operation: 'show', commit: sha256Commit },
  ]);
});

test('invalid review grants supply no obligations or credits', () => {
  const invalidGrants = [
    null,
    {},
    { target: { kind: 'none' } },
    { target: { kind: 'base' } },
    { target: { kind: 'base', commit: 'main' } },
    { target: { kind: 'commit' } },
    { target: { kind: 'commit', commit: 'abcdef1' } },
  ];
  for (const grant of invalidGrants) {
    assert.equal(requiredGitReadOperations(grant), null);
    const witness = witnessFor(grant);
    witness.observeLine(eventLine());
    assert.deepEqual(witness.summary().required, []);
    assert.deepEqual(witness.summary().credited, []);
    assert.equal(witness.summary().uncredited[0].refused, 'not-required');
  }
});

test('requires the attempt binding and the configured CLI name', () => {
  const options = { token, cliName, grant: uncommitted, ...receipt };
  for (const field of ['token', 'cliName', 'launchId', 'digest', 'protocolVersion']) {
    assert.throws(() => createGitReadWitness({ ...options, [field]: undefined }), TypeError);
  }
});

test('credits a bare command and fingerprints the exact captured UTF-8 output', () => {
  const witness = witnessFor();
  const output = `${responseFor('status', { output: ' M café.txt\n' })}\r\n`;
  witness.observeLine(Buffer.from(eventLine({ aggregated_output: output }), 'utf8'));
  assert.deepEqual(witness.summary(), {
    version: 1,
    launch_id: receipt.launchId,
    digest: receipt.digest,
    required: ['status', 'diff-head'],
    credited: [{
      operation: 'status',
      item_id: 'item_1',
      output_bytes: Buffer.byteLength(output, 'utf8'),
      output_sha256: createHash('sha256').update(output, 'utf8').digest('hex'),
    }],
    uncredited: [],
    missing: ['diff-head'],
    capture_lost: null,
    delivery: 'unverified',
  });
  assert.equal(GIT_READ_WITNESS_VERSION, 1);
});

test('credits an empty successful result from the Windows PowerShell wrapper', () => {
  const witness = witnessFor();
  witness.observeLine(eventLine());
  witness.observeLine(eventLine({
    id: 'item_2',
    command: `"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "${commandFor('diff-head')}"`,
    aggregated_output: `${responseFor('diff-head')}\n`,
  }));
  assert.deepEqual(witness.summary().credited.map(({ operation }) => operation), ['status', 'diff-head']);
  assert.deepEqual(witness.summary().missing, []);
  assert.equal(witness.summary().delivery, 'unverified');
});

test('credits the pinned commit in a pwsh wrapper with a trailing shell comment', () => {
  const witness = witnessFor(pinned);
  witness.observeLine(eventLine({
    command: `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "${commandFor('show')} --commit ${commit} # tag"`,
    aggregated_output: responseFor('show'),
  }));
  assert.deepEqual(witness.summary().credited.map(({ operation }) => operation), ['show']);
  assert.deepEqual(witness.summary().missing, []);
});

test('credits a base read with the exact whole-grant invocation', () => {
  const witness = witnessFor(base);
  witness.observeLine(eventLine({ command: `${commandFor('diff-base')} # tag`, aggregated_output: responseFor('diff-base') }));
  assert.deepEqual(witness.summary().credited.map(({ operation }) => operation), ['diff-base']);
  assert.deepEqual(witness.summary().missing, []);
});

const refusedCalls = [
  ['nonzero exit', { exit_code: 3 }, 'exit-status'],
  ['failed status', { status: 'failed' }, 'exit-status'],
  ['string exit code', { exit_code: '0' }, 'exit-status'],
  ['foreign key', { command: status.replace(token, 'another-key') }, 'foreign-key'],
  ['path override', { command: `${status} --paths one.txt` }, 'extra-tokens'],
  ['pipe', { command: `${status} | cat` }, 'extra-tokens'],
  ['semicolon', { command: `${status}; echo extra` }, 'extra-tokens'],
  ['and list', { command: `${status} && echo extra` }, 'extra-tokens'],
  ['or list', { command: `${status} || echo extra` }, 'extra-tokens'],
  ['redirection', { command: `${status} > out` }, 'extra-tokens'],
  ['backtick', { command: `${status} \`anything` }, 'extra-tokens'],
  ['subexpression', { command: `${status} $(echo extra)` }, 'extra-tokens'],
  ['second command', { command: `${status}\necho extra` }, 'extra-tokens'],
  ['second wrapper argument', { command: `pwsh.exe -Command "${status}" "echo extra"` }, 'extra-tokens', null],
  ['wrapper flags', { command: `pwsh.exe -NoProfile -Command "${status}"` }, 'extra-tokens', null],
  ['another wrapper', { command: `other.exe -Command "${status}"` }, 'extra-tokens', null],
  ['extra spaces', { command: `${status}  ` }, 'extra-tokens'],
  ['tab separator', { command: status.replace(' --binding ', '\t--binding ') }, 'extra-tokens', null],
  ['another CLI', { command: status.replace(cliName, 'other-bridge') }, 'extra-tokens'],
  ['wrong operation', { command: commandFor('diff-base') }, 'not-required', 'diff-base'],
  ['wrong launch', { aggregated_output: responseFor('status', { receipt: { ...receipt, launchId: 'other' } }) }, 'receipt-mismatch'],
  ['wrong digest', { aggregated_output: responseFor('status', { receipt: { ...receipt, digest: 'other' } }) }, 'receipt-mismatch'],
  ['wrong protocol', { aggregated_output: responseFor('status', { receipt: { ...receipt, protocolVersion: 8 } }) }, 'receipt-mismatch'],
  ['missing receipt', { aggregated_output: responseFor('status', { receipt: null }) }, 'receipt-mismatch'],
  ['refusal with valid receipt', { aggregated_output: responseFor('status', { ok: false }) }, 'not-success'],
  ['wrong response operation', { aggregated_output: responseFor('diff-head') }, 'not-success'],
  ['non-string response output', { aggregated_output: responseFor('status', { output: [] }) }, 'not-success'],
  ['two responses', { aggregated_output: `${responseFor('status')}\n${responseFor('status')}` }, 'not-success'],
  ['malformed response', { aggregated_output: '{not JSON}' }, 'not-success'],
  ['extra newline', { aggregated_output: `${responseFor('status')}\n\n` }, 'not-success'],
  ['echo with a Git-read mention', { command: `echo '${responseFor('status')}' # git-read` }, 'extra-tokens', null],
];

for (const [label, item, refused, operation = 'status'] of refusedCalls) {
  test(`refuses ${label}`, () => {
    const witness = witnessFor();
    witness.observeLine(eventLine(item));
    assert.deepEqual(witness.summary().credited, []);
    assert.deepEqual(witness.summary().uncredited, [{ operation, item_id: 'item_1', refused }]);
    assert.deepEqual(witness.summary().missing, ['status', 'diff-head']);
  });
}

test('refuses show with a missing or different full commit', () => {
  const witness = witnessFor(pinned);
  const show = commandFor('show');
  for (const command of [show, `${show} --commit ${'b'.repeat(40)}`]) {
    witness.observeLine(eventLine({ command, aggregated_output: responseFor('show') }));
  }
  assert.deepEqual(witness.summary().credited, []);
  assert.deepEqual(witness.summary().uncredited.map(({ refused }) => refused), ['extra-tokens', 'wrong-commit']);
  assert.deepEqual(witness.summary().missing, ['show']);
});

test('ignores malformed lines, other event types, and an echo of a valid response', () => {
  const witness = witnessFor();
  witness.observeLine('{broken event');
  witness.observeLine('null');
  witness.observeLine(eventLine({}, 'item.started'));
  witness.observeLine(eventLine({}, 'item.updated'));
  witness.observeLine(eventLine({ type: 'agent_message' }));
  witness.observeLine(eventLine({ command: `echo '${responseFor('status')}'` }));
  assert.deepEqual(witness.summary().credited, []);
  assert.deepEqual(witness.summary().uncredited, []);
});

test('keeps earlier credit and stops crediting when capture is lost', () => {
  const witness = witnessFor();
  witness.observeLine(eventLine());
  witness.noteCaptureLoss('dropped-line');
  witness.noteCaptureLoss('unterminated-tail');
  witness.observeLine(eventLine({ command: commandFor('diff-head'), aggregated_output: responseFor('diff-head') }));
  assert.equal(witness.summary().capture_lost, 'dropped-line');
  assert.deepEqual(witness.summary().credited.map(({ operation }) => operation), ['status']);
  assert.equal(witness.summary().uncredited[0].refused, 'capture-lost');
  assert.deepEqual(witness.summary().missing, ['diff-head']);
});

test('keeps the binding key out of summaries and isolates their records from caller edits', () => {
  const witness = witnessFor();
  witness.observeLine(eventLine({ id: `item_${token}`, aggregated_output: responseFor('status', { output: token }) }));
  witness.observeLine(eventLine({ id: token, command: `${status} --paths ${token}` }));
  witness.noteCaptureLoss(`dropped-${token}`);
  const summary = witness.summary();
  assert.equal(JSON.stringify(summary).includes(token), false);
  summary.required.length = 0;
  summary.credited[0].operation = 'diff-head';
  summary.uncredited[0].refused = token;
  assert.deepEqual(witness.summary().required, ['status', 'diff-head']);
  assert.deepEqual(witness.summary().missing, ['diff-head']);
  assert.equal(JSON.stringify(witness.summary()).includes(token), false);
});

test('retains at most 32 refused entries and one credit per operation', () => {
  const witness = witnessFor();
  for (let index = 0; index < 40; index++) {
    witness.observeLine(eventLine({ id: `item_${index}`, exit_code: index % 2 }));
  }
  const { credited, uncredited } = witness.summary();
  assert.deepEqual(credited.map(({ item_id }) => item_id), ['item_0']);
  assert.equal(uncredited.length, 20);
});

test('a proven call after 32 refused calls still earns credit', () => {
  const witness = witnessFor();
  for (let index = 0; index < 40; index++) {
    witness.observeLine(eventLine({ id: `bad_${index}`, exit_code: 1 }));
  }
  witness.observeLine(eventLine({ id: 'late', command: commandFor('diff-head'), aggregated_output: responseFor('diff-head') }));
  const { credited, uncredited, missing } = witness.summary();
  assert.equal(uncredited.length, 32);
  assert.equal(uncredited.at(-1).item_id, 'bad_31');
  assert.deepEqual(credited.map(({ item_id }) => item_id), ['late']);
  assert.deepEqual(missing, ['status']);
});
