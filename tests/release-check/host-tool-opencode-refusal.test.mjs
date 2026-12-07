/** Exercises Plan_84 S4c3b4a through the fixture and checks independent refusal witnesses. */
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { qualifyOpenCode } from '../../scripts/release-check/host-tool-opencode-qualify.mjs';
import { evaluateRefusal } from '../../scripts/release-check/host-tool-opencode-refusal.mjs';
import { parseOpenCodeStream } from '../../scripts/release-check/host-tool-opencode-stream.mjs';
import { orderRuleMessage } from '../../src/home/lib/order-rules.mjs';
import { withTempTree } from '../temp-tree.mjs';

const stub = fileURLToPath(new URL('./fixtures/host-tool-opencode/fake-opencode.mjs', import.meta.url));
const missingQuestions = orderRuleMessage('scout-questions', { violation: 'missing' }).trimEnd();

function qualify(tree, turn = 'refusal', overrides = {}) {
  return qualifyOpenCode({ turn, test: { stub, tree, version: '2.4.5', ...overrides } });
}

async function readStream(root) {
  const stdout = await readFile(path.join(root, 'capture', 'stdout.jsonl'), 'utf8');
  return parseOpenCodeStream(stdout);
}

test('qualifies the deterministic scout refusal with the provider error envelope and drains the worker', () =>
  withTempTree('opencode-refusal-', async (tree) => {
    const { root, launches, verdict } = await qualify(tree);
    const capture = path.join(root, 'capture');
    const { pairs, problems, sessionId } = await readStream(root);
    assert.deepEqual(problems, []);
    assert.equal(pairs.length, 1);
    const [call] = pairs;
    assert.equal(call.name, 'run');
    assert.equal(call.isError, true);
    assert.ok(call.resultText.includes(missingQuestions));
    const taskFile = path.join(root, 'project', 'probe order.md');
    assert.deepEqual(call.input, { role: 'codex-scout', task_file: taskFile });
    assert.doesNotMatch(await readFile(taskFile, 'utf8'), /^## Questions/mu);
    assert.deepEqual(verdict, {
      sessionId, projectWorktree: path.join(root, 'project'), toolErrored: true, refusalMatched: true,
      stubLaunches: 0, bridgeLaunches: 0, runsRootEntries: 0, continuationSeen: true, finalText: true,
      quiet: true, refused: true,
    });
    assert.deepEqual(launches.version, ['--version']);
    assert.equal(launches.run[0], 'run');
    assert.deepEqual(await readdir(path.join(root, 'runs')), []);
    for (const name of ['stub-argv.jsonl', 'launches.jsonl']) {
      await assert.rejects(stat(path.join(capture, name)), { code: 'ENOENT' });
    }
    const processes = (await readFile(path.join(capture, 'pids.jsonl'), 'utf8')).trimEnd().split(/\r?\n/u)
      .map((line) => JSON.parse(line));
    assert.deepEqual(processes.map(({ role }) => role).sort(), ['attempt', 'host']);
    for (const { pid } of processes) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }));

test('a missing task file produces a different error and does not qualify as a refusal', () =>
  withTempTree('opencode-refusal-foreign-', async (tree) => {
    const { root, verdict } = await qualify(tree, 'refusal-foreign');
    const { pairs: [call] } = await readStream(root);
    assert.equal(call.resultText, 'task_file must be an existing file.');
    assert.equal(verdict.toolErrored, true);
    assert.equal(verdict.refusalMatched, false);
    assert.equal(verdict.continuationSeen, true);
    assert.equal(verdict.refused, false);
  }));

test('a valid order launches the CLI and does not qualify as a refusal', () =>
  withTempTree('opencode-refusal-valid-', async (tree) => {
    const { verdict } = await qualify(tree, 'refusal', { validOrder: true });
    assert.equal(verdict.toolErrored, false);
    assert.equal(verdict.stubLaunches, 1);
    assert.equal(verdict.bridgeLaunches, 1);
    assert.equal(verdict.refused, false);
  }));

test('the refusal is recorded in session rows and completes the native log', () =>
  withTempTree('opencode-refusal-records-', async (tree) => {
    const { root, verdict } = await qualify(tree, 'refusal', { database: true, nativeLog: true });
    assert.equal(verdict.refused, true);
    const { pairs: [call] } = await readStream(root);
    const data = path.join(root, 'data', 'opencode');
    const db = new DatabaseSync(path.join(data, 'opencode.db'), { readOnly: true });
    try {
      const session = db.prepare('SELECT directory FROM session_v2 WHERE id = ?').get(verdict.sessionId);
      assert.equal(session.directory, verdict.projectWorktree.replaceAll('\\', '/'));
      const messages = db.prepare('SELECT data FROM session_message WHERE session_id = ? ORDER BY seq')
        .all(verdict.sessionId).map(({ data }) => JSON.parse(data));
      assert.deepEqual(messages.map(({ role }) => role), ['user', 'assistant', 'tool', 'assistant']);
      assert.deepEqual(JSON.parse(messages[2].content), {
        error: { type: 'unknown', message: call.resultText }, content: [],
      });
      assert.equal(messages[3].content, 'Plan_84 D9 rehearsal complete.');
      const part = db.prepare("SELECT data FROM session_part WHERE session_id = ? AND type = 'tool'")
        .get(verdict.sessionId);
      assert.deepEqual(JSON.parse(part.data).state, { status: 'error', input: call.input, error: call.resultText });
    } finally {
      db.close();
    }
    const log = await readFile(path.join(data, 'log', 'opencode.log'), 'utf8');
    assert.equal([...log.matchAll(/message="cli starting"/gu)].length, 3);
    assert.match(log, /message="location services booted"/u);
    assert.match(log, /msg="loading plugin"/u);
  }));

test('foreign instructions veto an otherwise complete refusal through the provider', () =>
  withTempTree('opencode-refusal-instructions-', async (tree) => {
    const { verdict } = await qualify(tree, 'refusal', {
      foreignInstruction: { phase: 'continuation', text: 'Refer to CLAUDE.md' },
    });
    assert.equal(verdict.refusalMatched, true);
    assert.equal(verdict.continuationSeen, true);
    assert.equal(verdict.finalText, true);
    assert.equal(verdict.refused, false);
    assert.ok(!JSON.stringify(verdict).includes('CLAUDE.md'));
  }));

test('each refusal witness is independently required', () => withTempTree('opencode-refusal-witnesses-', async (root) => {
  const tree = { project: root, captureDir: path.join(root, 'capture'), runsRoot: path.join(root, 'runs') };
  tree.stubArgv = path.join(tree.captureDir, 'stub-argv.jsonl');
  await Promise.all([mkdir(tree.captureDir), mkdir(tree.runsRoot)]);
  const marker = 'End of refusal turn.';
  const sessionID = 'ses_refusal_witnesses';
  const tool = {
    type: 'tool_use', sessionID,
    part: { tool: 'run', id: 'tool_1', state: { status: 'error', error: `${missingQuestions}\nAction: usage` } },
  };
  const final = { type: 'text', sessionID, part: { text: marker } };
  const writeStream = (...events) => writeFile(path.join(tree.captureDir, 'stdout.jsonl'),
    events.map((event) => JSON.stringify(event)).join('\n') + '\n', 'utf8');
  await writeStream(tool, final);
  const outcome = { versionOk: true, status: 0, timedOut: false, quiet: true };
  const call = { kind: 'tool-call' };
  const message = tool.part.state.error;
  const envelope = { error: { type: 'unknown', message }, content: [] };
  const continuation = { kind: 'continuation', toolContent: JSON.stringify(envelope) };
  const judge = (requests = [call, continuation], overrides = {}) =>
    evaluateRefusal(tree, requests, { ...outcome, ...overrides }, { marker, hasForeignInstructions: false });

  assert.equal((await judge()).refused, true);
  for (const overrides of [{ versionOk: false }, { status: 1 }, { timedOut: true }, { quiet: false }]) {
    assert.equal((await judge(undefined, overrides)).refused, false, JSON.stringify(overrides));
  }
  for (const requests of [[continuation], [call, call, continuation], [call], [call, continuation, continuation]]) {
    assert.equal((await judge(requests)).refused, false, JSON.stringify(requests.map(({ kind }) => kind)));
  }
  const wrongError = await judge([call, { ...continuation, toolContent: missingQuestions }]);
  assert.equal(wrongError.continuationSeen, false);
  assert.equal(wrongError.refused, false);
  for (const [label, toolContent] of [
    ['plain error text', message],
    ['different message', JSON.stringify({ ...envelope, error: { ...envelope.error, message: `${message}!` } })],
    ['different newline', JSON.stringify({ ...envelope, error: { ...envelope.error, message: message.replace('\n', '\r\n') } })],
    ['extra envelope key', JSON.stringify({ ...envelope, extra: true })],
    ['extra error key', JSON.stringify({ ...envelope, error: { ...envelope.error, extra: true } })],
    ['missing content', JSON.stringify({ error: envelope.error })],
    ['missing error type', JSON.stringify({ ...envelope, error: { message } })],
    ['different error type', JSON.stringify({ ...envelope, error: { ...envelope.error, type: 'other' } })],
    ['non-string error message', JSON.stringify({ ...envelope, error: { ...envelope.error, message: [message] } })],
    ['non-empty content', JSON.stringify({ ...envelope, content: [message] })],
    ['non-array content', JSON.stringify({ ...envelope, content: { length: 0 } })],
    ['non-object envelope', JSON.stringify([envelope])],
    ['non-object error', JSON.stringify({ ...envelope, error: [message] })],
    ['invalid JSON', '{invalid'],
    ['non-string tool content', envelope],
  ]) {
    const verdict = await judge([call, { ...continuation, toolContent }]);
    assert.equal(verdict.continuationSeen, false, label);
    assert.equal(verdict.refused, false, label);
  }
  for (const events of [
    [tool],
    [{ ...tool, sessionID: undefined }, { ...final, sessionID: undefined }],
    [tool, final, { type: 'error', sessionID }],
    [tool, tool, final],
    [tool, final, { ...final, sessionID: 'ses_other' }],
  ]) {
    await writeStream(...events);
    assert.equal((await judge()).refused, false, JSON.stringify(events.map(({ type }) => type)));
  }
  await writeStream(tool, final);
  await writeFile(tree.stubArgv, '', 'utf8');
  assert.equal((await judge()).refused, true);

  // The advisor required both launch witnesses and a clean runs root so each can veto the result independently.
  const bridgeWitness = path.join(tree.captureDir, 'launches.jsonl');
  await writeFile(bridgeWitness, '', 'utf8');
  const emptyBridgeWitness = await judge();
  assert.equal(emptyBridgeWitness.bridgeLaunches, 0);
  assert.equal(emptyBridgeWitness.refused, false);

  const cleanCapture = path.join(root, 'clean-capture');
  await mkdir(cleanCapture);
  tree.captureDir = cleanCapture;
  tree.stubArgv = path.join(cleanCapture, 'stub-argv.jsonl');
  await writeStream(tool, final);
  await writeFile(tree.stubArgv, '["run"]\n', 'utf8');
  const stubLaunch = await judge();
  assert.equal(stubLaunch.stubLaunches, 1);
  assert.equal(stubLaunch.refused, false);
  await writeFile(tree.stubArgv, '', 'utf8');
  await mkdir(path.join(tree.runsRoot, 'unexpected-run'));
  const dirtyRoot = await judge();
  assert.equal(dirtyRoot.runsRootEntries, 1);
  assert.equal(dirtyRoot.refused, false);
}));
