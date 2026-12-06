/** Checks that the Plan_84 D6 reader preserves tool evidence and exposes incomplete captures. */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  buildRefusalInput, buildVerbatimInput, parseClaudeStream,
} from '../../scripts/release-check/host-tool-claude-stream.mjs';
import { judgeRefusal, judgeVerbatim } from '../../scripts/release-check/host-tool-verdict.mjs';

const fixture = (name) => readFileSync(new URL(`./fixtures/host-tool-claude-stream/${name}.jsonl`, import.meta.url), 'utf8');
const expectedBytes = Buffer.from('  実行 ✓\r\nRUN=run-1\r\n', 'utf8');
const pluginTool = 'mcp__plugin_llm-bridge-probe_bridge__run';

test('reads the version, session, and exact announced probe tool name from init', () => {
  const { version, sessionId, tools, probeTools } = parseClaudeStream(fixture('verbatim'));
  assert.equal(version, '2.1.15');
  assert.equal(sessionId, '19affbc4-8018-46a8-93a7-6aa448a25f80');
  assert.deepEqual(tools, ['Read', 'mcp__plugin_other_storage__run', pluginTool]);
  assert.deepEqual(probeTools, [pluginTool]);
});

test('reports discovery only for the bridge server and run tool advertised in init', () => {
  const { tools, probeTools } = parseClaudeStream(fixture('unpaired'));
  assert.deepEqual(tools, ['Read', 'mcp__plugin_other_storage__run', 'mcp__bridge__check']);
  assert.deepEqual(probeTools, []);
  assert.deepEqual(parseClaudeStream(fixture('refusal')).probeTools, ['mcp__bridge__run']);
});

test('pairs by ID and concatenates text blocks byte for byte with CRLF framing and no final delimiter', () => {
  const stream = fixture('verbatim').replace(/\r?\n$/, '').replace(/\r?\n/g, '\r\n');
  const { pairs, problems } = parseClaudeStream(stream);
  assert.deepEqual(problems, []);
  assert.deepEqual(pairs, [{
    id: 'toolu_probe', name: pluginTool, input: { role: 'executor', task_file: '/probe/valid.md' },
    resultText: expectedBytes.toString('utf8'), isError: false,
  }]);
  assert.deepEqual(Buffer.from(pairs[0].resultText, 'utf8'), expectedBytes);
});

test('preserves string result content and its error flag', () => {
  const { pairs, problems } = parseClaudeStream(fixture('refusal'));
  assert.deepEqual(problems, []);
  assert.deepEqual(pairs, [{
    id: 'toolu_refusal', name: 'mcp__bridge__run', input: { role: 'executor', task_file: '/probe/invalid.md' },
    resultText: 'REFUSED: invalid order\r\n', isError: true,
  }]);
});

test('pairs multiple probe calls when they return in reverse order', () => {
  const [init, call, result, final] = fixture('refusal').split(/\r?\n/);
  const secondCall = call.replace('toolu_refusal', 'toolu_second');
  const secondResult = result.replace('toolu_refusal', 'toolu_second').replace('invalid order', 'second order');
  const { pairs, problems } = parseClaudeStream([init, call, secondCall, secondResult, result, final].join('\n'));
  assert.deepEqual(problems, []);
  assert.deepEqual(pairs.map(({ id, resultText }) => [id, resultText]), [
    ['toolu_refusal', 'REFUSED: invalid order\r\n'], ['toolu_second', 'REFUSED: second order\r\n'],
  ]);
});

test('reports orphan, missing and duplicate results with their IDs and line locations', () => {
  const { pairs, problems } = parseClaudeStream(fixture('unpaired'));
  assert.deepEqual(pairs, []);
  assert.deepEqual(problems, [
    { code: 'orphan-tool-result', id: 'toolu_orphan', line: 3 },
    { code: 'duplicate-tool-result', id: 'toolu_duplicate', lines: [3, 4] },
    { code: 'missing-tool-result', id: 'toolu_missing', line: 2 },
  ]);
});

test('reports invalid JSON and blank lines by physical line number and continues reading', () => {
  const [init, ...rest] = fixture('refusal').split(/\r?\n/);
  const { pairs, problems } = parseClaudeStream([init, 'truncated {', '', ...rest].join('\n'));
  assert.deepEqual(problems, [{ code: 'invalid-json', line: 2 }, { code: 'invalid-json', line: 3 }]);
  assert.equal(pairs[0].id, 'toolu_refusal');
});

test('does not use a result as evidence if its call ID or content is ambiguous', () => {
  const [init, call, result] = fixture('refusal').split(/\r?\n/);
  const duplicateCall = parseClaudeStream([init, call, call, result].join('\n'));
  assert.deepEqual(duplicateCall.pairs, []);
  assert.deepEqual(duplicateCall.problems, [{ code: 'duplicate-tool-use', id: 'toolu_refusal', lines: [2, 3] }]);

  const wrongContent = result.replace('"REFUSED: invalid order\\r\\n"', '[{"type":"image"}]');
  const invalidResult = parseClaudeStream([init, call, wrongContent].join('\n'));
  assert.deepEqual(invalidResult.pairs, []);
  assert.deepEqual(invalidResult.problems, [{ code: 'invalid-tool-result-content', id: 'toolu_refusal', line: 3 }]);
});

test('reports call and result blocks with missing correlation IDs', () => {
  const [init, call, result] = fixture('refusal').split(/\r?\n/);
  const { pairs, problems } = parseClaudeStream([
    init, call.replace('"id":"toolu_refusal",', ''), result.replace('"tool_use_id":"toolu_refusal",', ''),
  ].join('\n'));
  assert.deepEqual(pairs, []);
  assert.deepEqual(problems, [{ code: 'invalid-tool-use-id', line: 2 }, { code: 'invalid-tool-result-id', line: 3 }]);
});

test('builds the V input from independent bytes and fails for one changed byte', () => {
  const { pairs: [pair] } = parseClaudeStream(fixture('verbatim'));
  assert.deepEqual(judgeVerbatim(buildVerbatimInput(pair, { expected: expectedBytes })), {
    outcome: 'verified', reason: 'verbatim-match',
  });
  const differentBytes = Buffer.from(expectedBytes);
  differentBytes[0] = 0x09;
  assert.deepEqual(judgeVerbatim(buildVerbatimInput(pair, { expected: differentBytes })), {
    outcome: 'failed', reason: 'verbatim-mismatch',
  });
});

test('V cannot verify stdout bytes that were replaced during UTF-8 decoding', () => {
  const [, call, result] = fixture('refusal').split(/\r?\n/);
  const replacementText = result.replace('REFUSED: invalid order\\r\\n', '\uFFFD');
  const { pairs: [pair] } = parseClaudeStream([call, replacementText].join('\n'));
  assert.equal(pair.resultText, '\uFFFD');
  assert.deepEqual(judgeVerbatim(buildVerbatimInput(pair, { expected: Buffer.from([0xff]) })), {
    outcome: 'failed', reason: 'verbatim-mismatch',
  });
});

test('builds the R input from the refusal and the harness evidence', () => {
  const { pairs: [pair] } = parseClaudeStream(fixture('refusal'));
  const facts = {
    refusalMarker: 'REFUSED', launchAttempts: 0,
    runFoldersBefore: ['existing'], runFoldersAfter: ['existing'], runsRootUnchanged: true,
  };
  const input = buildRefusalInput(pair, facts);
  assert.deepEqual(input, { ...facts, toolResult: 'REFUSED: invalid order\r\n' });
  assert.deepEqual(judgeRefusal(input), { outcome: 'verified', reason: 'refusal-returned' });
  assert.deepEqual(judgeRefusal(buildRefusalInput(pair, { ...facts, launchAttempts: 1 })), {
    outcome: 'failed', reason: 'side-effect-observed',
  });
  assert.deepEqual(judgeRefusal(buildRefusalInput(pair, { ...facts, launchAttempts: undefined })), {
    outcome: 'inconclusive', reason: 'missing-side-effect-evidence',
  });
});
