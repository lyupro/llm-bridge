import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { dispatchFacts, openEvidenceLog } from '../../scripts/release-check/host-tool-opencode-spend-evidence.mjs';
import { ledgerReasons } from '../../scripts/release-check/host-tool-opencode-spend-ledger.mjs';
import { casePolicyReasons } from '../../scripts/release-check/host-tool-opencode-spend-policy.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const digests = { manifestDigest: 'a'.repeat(64), policyDigest: 'b'.repeat(64) };
const callId = (index = 1) => `f380a184-7993-45e0-a488-${String(index).padStart(12, '0')}`;
const emptyFacts = { model: null, thinking: null, effort: null, toolNames: [], toolUseId: null };
const toolUseId = 'toolu_probe_1';
const toolResult = { type: 'tool_result', tool_use_id: toolUseId, content: 'Tool output' };
const encode = (body) => Buffer.from(JSON.stringify(body), 'utf8');

function dispatch(overrides) {
  return {
    type: 'dispatch', callId: callId(), at: 1_767_000_000_001, kind: 'tool-turn',
    model: 'test-model', thinking: { type: 'enabled', budget_tokens: 8 }, effort: 'medium',
    toolNames: ['run'], toolUseId: null, outcome: 'reserved', reason: null, ...overrides,
  };
}

function logPath() {
  return path.join(makeTempTree('spend-evidence-'), 'evidence.jsonl');
}

test('create and append each sync the file before returning, and reopening keeps the rows', (t) => {
  const file = logPath();
  const sync = t.mock.method(fs, 'fsyncSync');
  syncBuiltinESMExports();
  try {
    const log = openEvidenceLog(file, digests);
    assert.equal(sync.mock.callCount(), 1);
    const header = JSON.stringify({ type: 'evidence', ...digests });
    assert.equal(fs.readFileSync(file, 'utf8'), `${header}\n`);
    assert.deepEqual(log.rows(), []);
    const reopened = openEvidenceLog(file, digests);
    assert.equal(sync.mock.callCount(), 1);

    const row = dispatch();
    log.append(row);
    assert.equal(sync.mock.callCount(), 2);
    assert.equal(fs.readFileSync(file, 'utf8'), `${header}\n${JSON.stringify(row)}\n`);
    assert.deepEqual(reopened.rows(), [row]);
    assert.deepEqual(openEvidenceLog(file, digests).rows(), [row]);
  } finally {
    sync.mock.restore();
    syncBuiltinESMExports();
  }
});

test('header accepts only lowercase digests and reopening binds both digests', () => {
  const file = logPath();
  for (const key of Object.keys(digests)) {
    for (const value of ['A'.repeat(64), 'a'.repeat(63), 'z'.repeat(64), null, undefined]) {
      assert.throws(() => openEvidenceLog(file, { ...digests, [key]: value }), TypeError);
      assert.equal(fs.existsSync(file), false);
    }
  }
  openEvidenceLog(file, digests);
  const before = fs.readFileSync(file, 'utf8');
  for (const key of Object.keys(digests)) {
    assert.throws(() => openEvidenceLog(file, { ...digests, [key]: 'c'.repeat(64) }),
      { name: 'TypeError', message: /line 1\b/u });
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  }
  const extra = JSON.stringify({ type: 'evidence', ...digests, extra: true });
  fs.writeFileSync(file, `${extra}\n`, 'utf8');
  assert.throws(() => openEvidenceLog(file, digests), { name: 'TypeError', message: /line 1\b/u });
});

test('reopening reports the line number of corrupt, incomplete, unapproved and duplicate rows', () => {
  const next = JSON.stringify(dispatch({ callId: callId(2) }));
  for (const damaged of [
    'not json\n', '\n', next, `${JSON.stringify(dispatch())}\n`,
    `${JSON.stringify(dispatch({ callId: callId(2), prompt: 'private' }))}\n`,
    `{"model":"hidden text",${next.slice(1)}\n`,
  ]) {
    const file = logPath();
    const log = openEvidenceLog(file, digests);
    log.append(dispatch());
    fs.appendFileSync(file, damaged, 'utf8');
    const lineError = { name: 'TypeError', message: /line 3\b/u };
    assert.throws(() => openEvidenceLog(file, digests), lineError);
    assert.throws(() => log.rows(), lineError);
    assert.throws(() => log.append(dispatch({ callId: callId(3) })), lineError);
  }
});

test('append rejects invalid rows without writing bytes', () => {
  const file = logPath();
  const log = openEvidenceLog(file, digests);
  const before = fs.readFileSync(file, 'utf8');
  const missingField = dispatch();
  delete missingField.model;
  for (const invalid of [
    null, [], missingField, dispatch({ extra: true }), dispatch({ type: 'other' }),
    dispatch({ callId: callId().toUpperCase() }), dispatch({ callId: callId().replace('45e0', '55e0') }),
    dispatch({ callId: callId().replace('a488', '7488') }),
    dispatch({ at: 0 }), dispatch({ at: 1.5 }), dispatch({ at: Number.MAX_SAFE_INTEGER + 1 }),
    dispatch({ kind: null }), dispatch({ kind: 'main' }),
    dispatch({ model: 'free text' }), dispatch({ model: 'a'.repeat(129) }), dispatch({ effort: '\n' }),
    dispatch({ effort: 5 }), dispatch({ toolUseId: 'private?id' }),
    dispatch({ thinking: { type: 'free text' } }), dispatch({ thinking: { budget_tokens: 8 } }),
    dispatch({ thinking: { type: 'adaptive', private: 'text' } }),
    dispatch({ thinking: { type: 'enabled', budget_tokens: 0 } }),
    dispatch({ thinking: { type: 'enabled', budget_tokens: 1.5 } }),
    dispatch({ toolNames: Array(1) }), dispatch({ toolNames: ['run', 'free text'] }),
    dispatch({ toolNames: Array(17).fill('run') }), dispatch({ toolNames: 'run' }),
    dispatch({ toolNames: Object.assign(['run'], { toJSON: () => ['private'] }) }),
    dispatch({ outcome: 'other' }), dispatch({ reason: 'body-invalid' }),
    dispatch({ outcome: 'refused', reason: null }), dispatch({ outcome: 'refused', reason: 'unknown-reason' }),
  ]) {
    assert.throws(() => log.append(invalid), TypeError);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  }
  log.append(dispatch());
  assert.deepEqual(log.rows(), [dispatch()]);
});

test('append refuses a duplicate callId even through another handle', () => {
  const file = logPath();
  const log = openEvidenceLog(file, digests);
  const other = openEvidenceLog(file, digests);
  log.append(dispatch());
  const before = fs.readFileSync(file, 'utf8');
  assert.throws(() => log.append(dispatch()), TypeError);
  assert.throws(() => other.append(dispatch({ at: 1 })), TypeError);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('refusals admit exactly the policy and ledger reason codes and can omit classification', () => {
  const file = logPath();
  const log = openEvidenceLog(file, digests);
  const rows = [...new Set([...casePolicyReasons, ...ledgerReasons])].map((reason, index) => dispatch({
    ...emptyFacts, callId: callId(index + 1), kind: null, outcome: 'refused', reason,
  }));
  for (const row of rows) log.append(row);
  assert.deepEqual(openEvidenceLog(file, digests).rows(), rows);
});

test('dispatchFacts extracts title, tool-turn and continuation facts from the wire fields', () => {
  const title = { model: 'test-title', stream: true, system: 'You name conversations briefly.' };
  assert.deepEqual(dispatchFacts(encode(title)), { ...emptyFacts, model: 'test-title' });

  const main = {
    model: 'test-model', stream: true, thinking: { type: 'enabled', budget_tokens: 8 },
    output_config: { effort: 'medium' }, tools: [{ name: 'run', description: 'Tool description' }],
    messages: [{ role: 'user', content: 'Probe prompt' }],
  };
  const facts = { model: 'test-model', thinking: main.thinking, effort: 'medium', toolNames: ['run'], toolUseId: null };
  assert.deepEqual(dispatchFacts(encode(main)), facts);

  const messages = [...main.messages,
    { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'run' }] },
    { role: 'user', content: [toolResult] },
  ];
  assert.deepEqual(dispatchFacts(encode({ ...main, messages })), { ...facts, toolUseId });
  assert.deepEqual(dispatchFacts(encode({ ...main, messages: messages.slice(0, -1) })), facts);
  assert.deepEqual(dispatchFacts(encode({ ...main, messages, system: [{ content: [toolResult] }] })), facts);
  assert.equal(dispatchFacts(encode({ ...main, system: [{ content: [toolResult] }] })).toolUseId, toolUseId);
});

test('dispatchFacts drops non-whitelisted values, bounds names, and clears facts on malformed JSON', () => {
  const names = Array.from({ length: 17 }, (_, index) => `run-${index}`);
  const body = {
    model: 'free text', thinking: { type: 'invalid type' }, effort: 'top-level',
    output_config: { effort: 'also free text' }, tools: [null, { name: '?' }, ...names.map((name) => ({ name }))],
    messages: [{ role: 'user', content: [{ ...toolResult, tool_use_id: 'invalid id' }] }],
  };
  assert.deepEqual(dispatchFacts(encode(body)), { ...emptyFacts, toolNames: names.slice(0, 16) });
  assert.deepEqual(dispatchFacts(encode({ thinking: { type: 'adaptive' } })),
    { ...emptyFacts, thinking: { type: 'adaptive' } });
  assert.deepEqual(dispatchFacts(encode({ thinking: { type: 'enabled', budget_tokens: -1 } })), emptyFacts);
  for (const invalid of [Buffer.from('{', 'utf8'), Buffer.from([0xff]), encode(null), encode([])]) {
    assert.deepEqual(dispatchFacts(invalid), emptyFacts);
  }
});

test('prompt and system canaries never reach the evidence file', () => {
  const file = logPath();
  const log = openEvidenceLog(file, digests);
  const marker = 'D15-PRIVATE-CANARY';
  const body = {
    model: 'test-model', stream: true, system: [{ type: 'text', text: marker }],
    messages: [{ role: 'user', content: [{ type: 'text', text: marker }] }],
    tools: [{ name: 'run', description: marker }],
  };
  log.append(dispatch(dispatchFacts(encode(body))));
  assert.ok(!fs.readFileSync(file, 'utf8').includes(marker));
  assert.deepEqual(log.rows(), [dispatch({ thinking: null, effort: null })]);
});
