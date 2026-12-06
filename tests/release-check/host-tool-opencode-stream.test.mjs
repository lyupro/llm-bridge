/** Checks the Plan_84 OpenCode reader against hand-written D7 tool events and D6 verdicts. */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  buildRefusalInput, buildVerbatimInput, parseOpenCodeStream,
} from '../../scripts/release-check/host-tool-opencode-stream.mjs';
import { judgeRefusal, judgeVerbatim } from '../../scripts/release-check/host-tool-verdict.mjs';

const fixture = (name) => readFileSync(new URL(`./fixtures/host-tool-opencode-stream/${name}.jsonl`, import.meta.url), 'utf8');
const expectedBytes = Buffer.from('  実行 ✓\r\nRUN=run-1\r\n', 'utf8');

test('reads the envelope session and leaves host identity to preflight', () => {
  const [start] = fixture('verbatim').split(/\r?\n/);
  const event = JSON.parse(start);
  event.part.sessionID = 'ses_part';
  event.version = 'synthetic';
  assert.deepEqual(parseOpenCodeStream(JSON.stringify(event)), {
    version: null, sessionId: 'ses_verbatim', tools: null, probeTools: [], pairs: [], problems: [],
  });
  assert.equal(parseOpenCodeStream('').sessionId, null);
});

test('keeps completed output byte for byte with CRLF framing and no final delimiter', () => {
  const stream = fixture('verbatim').replace(/\r?\n$/, '').replace(/\r?\n/g, '\r\n');
  const { probeTools, pairs, problems } = parseOpenCodeStream(stream);
  assert.deepEqual(probeTools, ['run']);
  assert.deepEqual(problems, []);
  assert.deepEqual(pairs, [{
    id: 'prt_verbatim', name: 'run', status: 'completed', input: { role: 'executor', task_file: '/probe/valid.md' },
    resultText: expectedBytes.toString('utf8'), isError: false,
  }]);
  assert.deepEqual(Buffer.from(pairs[0].resultText, 'utf8'), expectedBytes);
});

test('reads both a refusal and a denial from the terminal error text', () => {
  const { pairs, problems } = parseOpenCodeStream(fixture('refusal'));
  assert.deepEqual(problems, []);
  assert.deepEqual(pairs, [{
    id: 'prt_refusal', name: 'run', status: 'error', input: { role: 'executor', task_file: '/probe/missing.md' },
    resultText: 'task_file must be an existing file.', isError: true,
  }, {
    id: 'prt_deny', name: 'run', status: 'error', input: { role: 'executor', task_file: '/probe/valid.md' },
    resultText: 'Plan_84 probe denied by execute.before.', isError: true,
  }]);
});

test('reports the probe absent when the stream only uses other tools', () => {
  assert.deepEqual(parseOpenCodeStream(fixture('absent')), {
    version: null, sessionId: 'ses_absent', tools: null, probeTools: [], pairs: [], problems: [],
  });
});

test('reports numbered stream problems and retains a later unambiguous call', () => {
  const { probeTools, pairs, problems } = parseOpenCodeStream(fixture('malformed'));
  assert.deepEqual(probeTools, ['run']);
  assert.deepEqual(pairs.map(({ id }) => id), ['prt_valid']);
  assert.deepEqual(problems, [
    { code: 'invalid-json', line: 2 },
    { code: 'invalid-tool-result-id', line: 5 },
    { code: 'missing-tool-result', id: 'prt_open', line: 1 },
    { code: 'duplicate-tool-result', id: 'prt_duplicate', lines: [3, 4] },
    { code: 'invalid-tool-result-content', id: 'prt_bad_content', line: 6 },
  ]);
});

test('counts a non-terminal probe as seen and accepts its later terminal state by ID', () => {
  const [start] = fixture('malformed').split(/\r?\n/);
  const [, completed] = fixture('verbatim').split(/\r?\n/);
  const pending = parseOpenCodeStream(start);
  assert.deepEqual(pending.probeTools, ['run']);
  assert.deepEqual(pending.pairs, []);
  assert.deepEqual(pending.problems, [{ code: 'missing-tool-result', id: 'prt_open', line: 1 }]);

  const terminal = JSON.parse(completed);
  terminal.part.id = 'prt_open';
  terminal.sessionID = 'ses_malformed';
  const { pairs, problems } = parseOpenCodeStream(`${start}\n${JSON.stringify(terminal)}\n`);
  assert.deepEqual(problems, []);
  assert.deepEqual(pairs.map(({ id, status }) => [id, status]), [['prt_open', 'completed']]);
});

test('counts blank lines and reports a non-terminal probe without an ID', () => {
  const [start] = fixture('malformed').split(/\r?\n/);
  const pending = JSON.parse(start);
  delete pending.part.id;
  const { probeTools, pairs, problems } = parseOpenCodeStream(`\n${JSON.stringify(pending)}\n`);
  assert.deepEqual(probeTools, ['run']);
  assert.deepEqual(pairs, []);
  assert.deepEqual(problems, [
    { code: 'invalid-json', line: 1 },
    { code: 'invalid-tool-use-id', line: 2 },
  ]);
});

test('builds the V input from independent bytes and fails for one changed byte', () => {
  const { pairs: [pair] } = parseOpenCodeStream(fixture('verbatim'));
  assert.deepEqual(judgeVerbatim(buildVerbatimInput(pair, { expected: expectedBytes })), {
    outcome: 'verified', reason: 'verbatim-match',
  });
  const differentBytes = Buffer.from(expectedBytes);
  differentBytes[0] = 0x09;
  assert.deepEqual(judgeVerbatim(buildVerbatimInput(pair, { expected: differentBytes })), {
    outcome: 'failed', reason: 'verbatim-mismatch',
  });
});

test('builds the R input from each error and the independent side-effect evidence', () => {
  const { pairs } = parseOpenCodeStream(fixture('refusal'));
  const markers = ['task_file must be an existing file.', 'Plan_84 probe denied by execute.before.'];
  for (const [index, pair] of pairs.entries()) {
    const facts = {
      refusalMarker: markers[index], launchAttempts: 0,
      runFoldersBefore: ['existing'], runFoldersAfter: ['existing'], runsRootUnchanged: true,
    };
    const input = buildRefusalInput(pair, facts);
    assert.deepEqual(input, { ...facts, toolResult: markers[index] });
    assert.deepEqual(judgeRefusal(input), { outcome: 'verified', reason: 'refusal-returned' });
    assert.deepEqual(judgeRefusal(buildRefusalInput(pair, { ...facts, launchAttempts: 1 })), {
      outcome: 'failed', reason: 'side-effect-observed',
    });
  }
});
