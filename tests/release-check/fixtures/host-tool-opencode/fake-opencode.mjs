/** Drives the real plugin and the scripted provider in Plan_84 D9 tests through Node. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startDetachedWriter } from './detached-writer.mjs';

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
  console.log(JSON.stringify({ type, sessionID: 'ses_plan84_fixture', part }));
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
  const { default: plugin } = await import(pathToFileURL(path.join(pluginDir, 'index.js')).href);
  const tools = [];
  await plugin.setup({ tool: { transform: (edit) => edit({ add: (tool) => tools.push(tool) }) } });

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
  const first = await post(options, firstBody);
  assert.equal(first.at(-1).finish_reason, 'tool_calls');
  if (mode === 'two-tool-calls') await post(options, body);
  if (mode === 'hang') return hang();

  const fragments = first.flatMap(({ delta }) => delta.tool_calls ?? []);
  const [{ id, function: { name } }] = fragments;
  const argsText = fragments.map((fragment) => fragment.function.arguments).join('');
  const input = JSON.parse(argsText);
  const output = (await tools.find((tool) => tool.name === name).execute(input)).content;
  emit('tool_use', { id: 'part_run', tool: name, state: { status: 'completed', input, output } });
  if (mode === 'no-continuation') return;

  messages.push(
    { role: 'assistant', tool_calls: [{ id, type: 'function', function: { name, arguments: argsText } }] },
    { role: 'tool', tool_call_id: id, content: mode === 'empty-continuation' ? '' : output },
  );
  if (foreign?.phase === 'continuation') messages.push({ role: 'system', content: foreign.text });
  const continuation = await post(options, body);
  assert.equal(continuation.at(-1).finish_reason, 'stop');
  if (mode === 'two-continuations') await post(options, body);
  emit('text', { text: continuation.map(({ delta }) => delta.content ?? '').join('') });
  emit('step_finish', { reason: 'stop' });
  if (mode === 'detached-writer') startDetachedWriter(process.env.HOST_TOOL_PROBE_CAPTURE_DIR);
}

const args = process.argv.slice(2);
assert.equal(process.env.OPENCODE_DISABLE_CLAUDE_CODE, '1');
assert.equal(process.env.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
assert.equal(process.env.OPENCODE_TEST_HOME, path.resolve('..', 'home'));
if (args.length === 1 && args[0] === '--version') {
  assert.ok(process.env.FAKE_OPENCODE_VERSION);
  console.log(process.env.FAKE_OPENCODE_VERSION);
} else {
  await run(args);
}
