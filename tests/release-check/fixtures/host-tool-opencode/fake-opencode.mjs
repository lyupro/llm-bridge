/** Drives the real plugin and the scripted provider in Plan_84 D9 tests through Node. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { startDetachedWriter } from './detached-writer.mjs';
import { appendCliStart, appendServerRecords } from './fake-opencode-log.mjs';

const sessionId = process.env.FAKE_OPENCODE_SESSION_ID ?? 'ses_plan84_fixture';
const messageId = (seq) => `${sessionId}_msg_${seq}`;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const database = process.env.FAKE_OPENCODE_DB === '1';
// Keep native logging opt-in for the Plan_84 D11 rehearsal.
const nativeLog = database && process.env.FAKE_OPENCODE_LOG === '1';
const serveArgs = ['serve', '--stdio', '--port', '0'];

async function post(options, body, expectedStatus = 200) {
  const response = await fetch(`${options.baseURL}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${options.apiKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.status, expectedStatus);
  if (expectedStatus !== 200) return response.json();
  const chunks = (await response.text()).trimEnd().split('\n\n');
  assert.equal(chunks.pop(), 'data: [DONE]');
  return chunks.map((chunk) => JSON.parse(chunk.slice('data: '.length)).choices[0]);
}

function emit(type, part) {
  console.log(JSON.stringify({ type, sessionID: sessionId, part }));
}

function createDatabaseTables(db, now) {
  const initialized = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'migration'").get();
  // The 2026-12-06 ~23:12 Plan_84 journal records the keys and links the case policy needs.
  db.exec(`
    CREATE TABLE IF NOT EXISTS project (
      id TEXT PRIMARY KEY, worktree TEXT NOT NULL, time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL, sandboxes TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS session_v2 (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES project(id),
      slug TEXT NOT NULL, directory TEXT NOT NULL, version TEXT NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS session_message (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES session_v2(id),
      type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL, data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS session_part (
      message_id TEXT NOT NULL REFERENCES session_message(id),
      session_id TEXT NOT NULL REFERENCES session_v2(id),
      ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (message_id, ordinal)
    );
    CREATE TABLE IF NOT EXISTS instruction_state (
      session_id TEXT PRIMARY KEY REFERENCES session_v2(id), epoch_start INTEGER NOT NULL,
      through_seq INTEGER NOT NULL, initial_values TEXT NOT NULL, current_values TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS instruction_blob (hash TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS event_sequence (aggregate_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, owner_id TEXT);
    CREATE TABLE IF NOT EXISTS space (
      space TEXT NOT NULL, key TEXT NOT NULL, value TEXT, revision INTEGER NOT NULL, PRIMARY KEY (space, key)
    );
    CREATE TABLE IF NOT EXISTS migration (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS account (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS control_account (email TEXT NOT NULL, url TEXT NOT NULL, PRIMARY KEY (email, url));
    CREATE TABLE IF NOT EXISTS credential (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS account_state (id INTEGER PRIMARY KEY);
  `);
  // The same journal marks space and the migration ledger as profile setup, so later turns leave them intact.
  if (!initialized) {
    db.prepare("INSERT INTO space (space, key, value, revision) VALUES ('', 'epoch', ?, 1)").run(randomUUID());
    db.prepare(`
      INSERT INTO migration (id, time_completed)
      VALUES ('fixture-project', ?), ('fixture-session', ?), ('fixture-instructions', ?)
    `).run(now, now, now);
  }
  return !initialized;
}

async function writeDatabase(writeRows) {
  // Plan_84 journal 2026-12-06 ~20:55 found the real history one level below XDG_DATA_HOME.
  const directory = path.join(process.env.XDG_DATA_HOME, 'opencode');
  await mkdir(directory, { recursive: true });
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(directory, 'opencode.db'));
  try {
    db.exec('PRAGMA journal_mode = WAL; BEGIN IMMEDIATE;');
    const result = writeRows(db, Date.now());
    db.exec('COMMIT;');
    return result;
  } finally {
    // The snapshots in Plan_84 journal 2026-12-07 ~11:55 require the fixture writer to have drained.
    db.close();
  }
}

function insertMessages(db, messages, firstSeq, now) {
  const addMessage = db.prepare(`
    INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const [index, message] of messages.entries()) {
    const seq = firstSeq + index;
    addMessage.run(messageId(seq), sessionId, message.role, seq, now, now, JSON.stringify(message));
  }
}

function insertPart(db, seq, type, callId, now, part) {
  db.prepare(`
    INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data)
    VALUES (?, ?, 0, ?, ?, ?, ?, ?)
  `).run(messageId(seq), sessionId, type, callId, now, now, JSON.stringify(part));
}

function startTurn(messages, callId, runningPart) {
  return writeDatabase((db, now) => {
    const bootstrapped = createDatabaseTables(db, now);
    const worktree = process.cwd().replaceAll('\\', '/');
    let projectId = db.prepare('SELECT id FROM project WHERE worktree = ?').get(worktree)?.id;
    if (projectId === undefined) {
      projectId = hash(worktree);
      db.prepare(`
        INSERT INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES (?, ?, ?, ?, '[]')
      `).run(projectId, worktree, now, now);
    }
    db.prepare(`
      INSERT INTO session_v2 (id, project_id, slug, directory, version, time_created, time_updated)
      VALUES (?, ?, ?, ?, '2.4.5', ?, ?)
    `).run(sessionId, projectId, sessionId, worktree, now, now);

    insertMessages(db, messages, 0, now);
    insertPart(db, 1, 'tool', callId, now, runningPart);
    return bootstrapped;
  });
}

function finishTurn({ messages, firstSeq, toolPart, finalPart }) {
  return writeDatabase((db, now) => {
    insertMessages(db, messages.slice(firstSeq), firstSeq, now);
    // S4c3b5 compares case endpoints, so this part still counts as a new row for this turn.
    const { changes } = db.prepare(`
      UPDATE session_part SET data = ?, time_updated = ?
      WHERE message_id = ? AND session_id = ? AND ordinal = 0
    `).run(JSON.stringify(toolPart), now, messageId(1), sessionId);
    assert.equal(changes, 1);
    const lastSeq = messages.length - 1;
    insertPart(db, lastSeq, 'text', null, now, finalPart);

    const initial = `Project worktree: ${process.cwd().replaceAll('\\', '/')}`;
    const current = `Rehearsal instructions for ${sessionId}`;
    const initialHash = hash(initial);
    const currentHash = hash(current);
    const addBlob = db.prepare('INSERT INTO instruction_blob (hash, value) VALUES (?, ?) ON CONFLICT(hash) DO NOTHING');
    addBlob.run(initialHash, initial);
    addBlob.run(currentHash, current);
    db.prepare(`
      INSERT INTO instruction_state (session_id, epoch_start, through_seq, initial_values, current_values)
      VALUES (?, 0, ?, ?, ?)
    `).run(sessionId, lastSeq, JSON.stringify({ project: initialHash }), JSON.stringify({ run: currentHash }));
    db.prepare('INSERT INTO event_sequence (aggregate_id, seq) VALUES (?, ?)').run(sessionId, lastSeq);
  });
}

async function hang() {
  // The standalone process has a descendant, so killing just the fixture PID cannot pass.
  const witness = path.join(process.env.HOST_TOOL_PROBE_CAPTURE_DIR, 'descendant-port.txt');
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { writeFileSync } from 'node:fs';
    import { createServer } from 'node:http';
    const server = createServer((request, response) => response.end('alive'));
    server.listen(0, '127.0.0.1', () => {
      writeFileSync(process.argv[1], String(server.address().port), 'utf8');
    });
    setTimeout(() => server.close(), 30_000).unref();
  `, witness], { stdio: 'ignore', windowsHide: true });
  await once(child, 'exit');
}

async function exitAfterStubLaunch() {
  const stubArgv = path.join(process.env.HOST_TOOL_PROBE_CAPTURE_DIR, 'stub-argv.jsonl');
  const deadline = performance.now() + 5_000;
  while (performance.now() < deadline) {
    const launches = await readFile(stubArgv, 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    if (launches.includes('\n')) process.exit(0);
    await delay(25);
  }
  assert.fail('Stub launch was not witnessed.');
}

async function run(args) {
  assert.deepEqual(args.slice(0, 5), ['run', '--standalone', '--format', 'json', '--model']);
  const [, , , , , model, prompt] = args;
  assert.equal(args.length, 7);
  assert.ok(prompt);
  assert.equal(process.env.OPENCODE_CONFIG, path.join(process.cwd(), 'opencode.json'));
  for (const key of ['ANTHROPIC_API_KEY', 'OPENCODE_CONFIG_DIR', 'HOST_TOOL_STUB_ARGV']) {
    assert.ok(!Object.hasOwn(process.env, key), `${key} reached the OpenCode child`);
  }
  const cfg = JSON.parse(await readFile(process.env.OPENCODE_CONFIG, 'utf8'));
  const [providerId, modelId] = model.split('/');
  const { options, models } = cfg.provider[providerId];
  assert.ok(models[modelId].tool_call);
  assert.equal(options.apiKey, 'dummy');
  const [pluginDir] = cfg.plugins;
  let serverRun;
  if (nativeLog) {
    await appendCliStart(args);
    serverRun = await appendCliStart(serveArgs);
  }
  const { default: plugin } = await import(pathToFileURL(path.join(pluginDir, 'index.js')).href);
  const tools = [];
  const cliArgv = process.argv;
  try {
    // This test double loads the plugin in-process. Model the server argv so
    // D11 arbiter pre-mortem 3 exercises the plugin witness separately from the log.
    process.argv = [process.execPath, cliArgv[1], ...serveArgs];
    await plugin.setup({ tool: { transform: (edit) => edit({ add: (tool) => tools.push(tool) }) } });
  } finally {
    process.argv = cliArgv;
  }

  const mode = process.env.FAKE_OPENCODE_MODE;
  const foreign = JSON.parse(process.env.FAKE_OPENCODE_FOREIGN_INSTRUCTION ?? 'null');
  if (mode !== 'no-title') {
    const titleBody = {
      model: modelId,
      messages: [
        { role: 'system', content: 'You name conversations so the user can find them later in a list of past sessions.' },
        { role: 'user', content: `Here is the first message of the conversation:\n\n${prompt}\n\nReply with only the title.` },
      ],
      stream: true,
      stream_options: { include_usage: true },
    };
    if (foreign?.phase === 'title') titleBody.messages[1].content += `\n${foreign.text}`;
    const title = await post(options, titleBody);
    assert.equal(title.at(-1).finish_reason, 'stop');
    if (mode === 'two-titles') await post(options, titleBody);
  }
  const messages = [{ role: 'user', content: prompt }];
  if (mode === 'extra-mismatch') {
    const error = await post(options, { model: modelId, stream: true, messages }, 400);
    assert.deepEqual(error, { error: { code: 'missing-tool' } });
  }
  const body = {
    model: modelId, stream: true, messages,
    tools: tools.map(({ name, description, input }) => ({
      type: 'function', function: { name, description, parameters: input },
    })),
  };
  const firstBody = foreign?.phase === 'tool-call'
    ? { ...body, messages: [...messages, { role: 'system', content: foreign.text }] }
    : body;
  // Plan_84 S4c3b5 observes the session before the tool can block.
  if (mode !== 'no-step-start') {
    console.log(JSON.stringify({
      type: 'step_start', timestamp: Date.now(), sessionID: sessionId,
      part: { id: 'prt_start', sessionID: sessionId, messageID: messageId(1), type: 'step-start' },
    }));
  }
  const first = await post(options, firstBody);
  assert.equal(first.at(-1).finish_reason, 'tool_calls');
  if (mode === 'two-tool-calls') await post(options, body);
  if (mode === 'hang') return hang();

  const fragments = first.flatMap(({ delta }) => delta.tool_calls ?? []);
  const [{ id, function: { name } }] = fragments;
  const argsText = fragments.map((fragment) => fragment.function.arguments).join('');
  const input = JSON.parse(argsText);
  const tool = tools.find((tool) => tool.name === name);
  assert.ok(tool);
  messages.push({ role: 'assistant', tool_calls: [{ id, type: 'function', function: { name, arguments: argsText } }] });
  const firstSeq = messages.length;
  const part = { id: 'part_run', tool: name };
  if (database) {
    // The interrupted S4c3b5 turn kills this process while the tool waits.
    const bootstrapped = await startTurn(messages, id, { ...part, state: { status: 'running', input } });
    if (nativeLog) {
      await appendServerRecords(serverRun, {
        project: process.cwd(), configFile: path.join(process.env.XDG_CONFIG_HOME, 'opencode', 'opencode.json'),
        pluginDir, bootstrapped,
      });
    }
  }
  let state;
  let output;
  let toolContent;
  try {
    const execution = tool.execute(input);
    ({ content: output } = await (mode === 'exit-while-tool-waits'
      ? Promise.race([execution, exitAfterStubLaunch()])
      : execution));
    toolContent = output;
  } catch (error) {
    // Plan_84 journal 2026-12-07 ~13:35 and advisor 2026-12-06_235223_plan84-s4c3b-rehearsal-20261206
    // require the plugin error in both the OpenCode tool state and the provider continuation.
    output = error.message;
    state = { status: 'error', input, error: output };
    toolContent = JSON.stringify({ error: { type: 'unknown', message: output }, content: [] });
  }
  const reportedOutput = mode === 'normalize-tool-result' ? output.replaceAll('\r\n', '\n') : output;
  const toolPart = { ...part, state: state ?? { status: 'completed', input, output: reportedOutput } };
  emit('tool_use', toolPart);
  if (mode === 'no-continuation') return;

  messages.push({ role: 'tool', tool_call_id: id, content: mode === 'empty-continuation' ? '' : toolContent });
  if (foreign?.phase === 'continuation') messages.push({ role: 'system', content: foreign.text });
  const continuation = await post(options, body);
  assert.equal(continuation.at(-1).finish_reason, 'stop');
  if (mode === 'two-continuations') await post(options, body);
  const finalPart = { text: continuation.map(({ delta }) => delta.content ?? '').join('') };
  if (database) {
    await finishTurn({
      messages: [...messages, { role: 'assistant', content: finalPart.text }], firstSeq, toolPart, finalPart,
    });
    if (nativeLog && mode === 'foreign-log-record') {
      // D11 arbiter pre-mortem 1 requires rejecting a copied prompt even with the original prefix intact.
      const foreignArgs = JSON.stringify(JSON.stringify([...args.slice(0, -1), 'Foreign rehearsal prompt.']));
      const record = [
        `timestamp=${new Date().toISOString()} level=INFO run=${serverRun}`,
        `message="cli starting" version=2.4.5 channel=latest local=false args=${foreignArgs} role=cli\n`,
      ].join(' ');
      await appendFile(path.join(process.env.XDG_DATA_HOME, 'opencode', 'log', 'opencode.log'), record, 'utf8');
    }
  }
  emit('text', finalPart);
  emit('step_finish', { reason: 'stop' });
  if (mode === 'detached-writer') startDetachedWriter(process.env.HOST_TOOL_PROBE_CAPTURE_DIR);
}

const args = process.argv.slice(2);
assert.equal(process.env.OPENCODE_DISABLE_CLAUDE_CODE, '1');
assert.equal(process.env.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
assert.equal(process.env.OPENCODE_TEST_HOME, path.resolve('..', 'home'));
if (nativeLog) {
  const capture = path.join(process.env.HOST_TOOL_PROBE_CAPTURE_DIR, 'launch-argv.jsonl');
  await appendFile(capture, JSON.stringify(args) + '\n', 'utf8');
}
if (args.length === 1 && args[0] === '--version') {
  assert.ok(process.env.FAKE_OPENCODE_VERSION);
  if (nativeLog) await appendCliStart(args);
  console.log(process.env.FAKE_OPENCODE_VERSION);
} else {
  await run(args);
}
