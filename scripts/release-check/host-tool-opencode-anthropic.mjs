/** Serves the independent Anthropic Messages witness for Plan_84 D13/D14. */
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';

const loopback = '127.0.0.1';
const messagesPath = '/v1/messages';

function isTitlePrompt(system) {
  // Scout Q4 separates the auxiliary title request by its prompt, regardless of model or arrival order.
  const isTitleText = (text) => typeof text === 'string' && text.startsWith('You name conversations');
  return isTitleText(system) || (Array.isArray(system) &&
    system.some((block) => block?.type === 'text' && isTitleText(block.text)));
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

function recordDispatch(record, body, toolUseId) {
  // Scout Q2/Q3: retain the effective wire fields without retaining the request or any header value.
  if (typeof body?.model === 'string') record.model = body.model;
  if (typeof body?.max_tokens === 'number') record.max_tokens = body.max_tokens;
  const thinking = body?.thinking;
  if (thinking && typeof thinking === 'object' && !Array.isArray(thinking)) {
    record.thinking = {};
    for (const [field, type] of [['type', 'string'], ['budget_tokens', 'number'], ['display', 'string']]) {
      if (typeof thinking[field] === type) record.thinking[field] = thinking[field];
    }
  }
  if (typeof body?.output_config?.effort === 'string') record.effort = body.output_config.effort;
  if (Array.isArray(body?.tools)) {
    record.toolNames = body.tools.map((tool) => tool?.name).filter((name) => typeof name === 'string');
  }

  let matchedUserResult = false;
  if (!Array.isArray(body?.messages)) return matchedUserResult;
  for (const message of body.messages) {
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (message.role === 'assistant' && block?.type === 'tool_use' && typeof block.id === 'string') {
        record.toolUseIds.push(block.id);
      }
      if (block?.type === 'tool_result') {
        const id = typeof block.tool_use_id === 'string' ? block.tool_use_id : null;
        record.toolResults.push({ tool_use_id: id, text: toolResultText(block.content) });
        if (message.role === 'user' && id === toolUseId) matchedUserResult = true;
      }
    }
  }
  return matchedUserResult;
}

function writeEvent(response, type, fields) {
  response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
}

function streamMessage(response, record, { block, deltas, stopReason }) {
  // Scout Q7: the native adapter consumes named Messages events and cumulative output usage.
  writeEvent(response, 'message_start', { message: {
    id: `msg_probe_${record.index}`, type: 'message', role: 'assistant', model: record.model,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
  } });
  writeEvent(response, 'content_block_start', { index: 0, content_block: block });
  for (const delta of deltas) writeEvent(response, 'content_block_delta', { index: 0, delta });
  writeEvent(response, 'content_block_stop', { index: 0 });
  writeEvent(response, 'message_delta', {
    delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: deltas.length },
  });
  writeEvent(response, 'message_stop');
  response.end();
}

function textReply(text) {
  return {
    block: { type: 'text', text: '' },
    deltas: [{ type: 'text_delta', text }],
    stopReason: 'end_turn',
  };
}

export async function startAnthropicFixture({
  toolName = 'run', toolUseId = 'toolu_probe_1', toolInput, role, task_file, titleText, finalText, mode,
}) {
  if (typeof titleText !== 'string') throw new TypeError('titleText must be a string');
  if (mode !== 'hang' && typeof finalText !== 'string') throw new TypeError('finalText must be a string');
  if (typeof toolName !== 'string' || !toolName || typeof toolUseId !== 'string' || !toolUseId) {
    throw new TypeError('toolName and toolUseId must be nonempty strings');
  }
  if (toolInput === undefined) {
    if (typeof role !== 'string' || typeof task_file !== 'string') {
      throw new TypeError('role and task_file must be strings when toolInput is omitted');
    }
    toolInput = { role, task_file };
  }
  const args = JSON.stringify(toolInput);
  if (!args?.startsWith('{')) throw new TypeError('toolInput must serialize to a JSON object');
  const split = Math.floor(args.length / 2);
  const toolReply = {
    block: { type: 'tool_use', id: toolUseId, name: toolName, input: {} },
    deltas: [args.slice(0, split), args.slice(split)]
      .map((partial_json) => ({ type: 'input_json_delta', partial_json })),
    stopReason: 'tool_use',
  };

  const arrivals = [];
  const openResponses = new Set();
  let toolDispatched = false;
  const server = createServer(async (request, response) => {
    const queryStart = request.url.indexOf('?');
    const record = {
      index: arrivals.length + 1,
      method: request.method,
      path: queryStart === -1 ? request.url : request.url.slice(0, queryStart),
      query: queryStart === -1 ? '' : request.url.slice(queryStart + 1),
      apiKeyPresent: request.headers['x-api-key'] !== undefined,
      toolNames: [],
      toolUseIds: [],
      toolResults: [],
      kind: 'mismatch',
    };
    // D14 needs independent ingress evidence even for attempts that fail route or body checks.
    arrivals.push(record);
    response.setHeader('Connection', 'close');
    openResponses.add(response);
    response.once('close', () => openResponses.delete(response));

    const mismatch = (code, status = 400) => {
      record.mismatch = code;
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: { code } }));
    };
    const chunks = [];
    try {
      for await (const chunk of request) chunks.push(chunk);
    } catch {
      record.mismatch = 'incomplete-body';
      response.destroy();
      return;
    }
    if (response.writableEnded || response.destroyed) return;

    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      // Q2 only needs parsed, allowlisted evidence. Malformed bytes are discarded.
    }
    const matchedUserResult = recordDispatch(record, body, toolUseId);
    if (record.method !== 'POST' || record.path !== messagesPath || record.query !== 'beta=true') {
      return mismatch('not-found', 404);
    }
    if (body === undefined) return mismatch('invalid-json');
    if (body?.stream !== true) return mismatch('stream-required');
    if (!record.model) return mismatch('unexpected-request');

    let reply;
    if (record.toolResults.length > 0) {
      // Scout Q4 ties the user result and echoed assistant history to the fixture's dispatched ID.
      if (!toolDispatched || !matchedUserResult || !record.toolUseIds.includes(toolUseId)) {
        return mismatch('unexpected-request');
      }
      record.kind = 'continuation';
      reply = textReply(finalText);
    } else if ((!Object.hasOwn(body, 'tools') || (Array.isArray(body.tools) && body.tools.length === 0)) &&
        isTitlePrompt(body.system)) {
      record.kind = 'title';
      reply = textReply(titleText);
    } else if (Array.isArray(body.tools) && body.tools.length > 0) {
      if (!record.toolNames.includes(toolName)) return mismatch('missing-tool');
      record.kind = 'tool';
      reply = toolReply;
    } else {
      return mismatch('unexpected-request');
    }

    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (record.kind === 'continuation' && mode === 'hang') {
      // D13 interruption needs an established stream that stays open until fixture teardown.
      response.flushHeaders();
      return;
    }
    streamMessage(response, record, reply);
    if (record.kind === 'tool') toolDispatched = true;
  });

  // D13/D14 keep the synthetic witness on numeric loopback, with no configurable bind address.
  await once(server.listen(0, loopback), 'listening');
  const { port } = server.address();
  let closing;
  return {
    baseURL: `http://${loopback}:${port}/v1`,
    port,
    arrivals,
    close() {
      return closing ??= new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
        for (const response of openResponses) response.end();
      });
    },
  };
}

export async function writeAnthropicProbeConfig(dir, { baseURL, modelId, variant, plugins }) {
  const validId = /^[a-z0-9][a-z0-9.-]*$/u;
  if (typeof modelId !== 'string' || !validId.test(modelId)) throw new TypeError('Invalid modelId');
  if (variant !== undefined && (typeof variant !== 'string' || !validId.test(variant))) {
    throw new TypeError('Invalid variant');
  }
  const match = typeof baseURL === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/v1$/u.exec(baseURL);
  if (!match || Number(match[1]) > 65_535) throw new TypeError('baseURL must be http://127.0.0.1:<port>/v1');
  if (plugins !== undefined &&
      (!Array.isArray(plugins) || [...plugins].some((plugin) => typeof plugin !== 'string' || !path.isAbsolute(plugin)))) {
    throw new TypeError('plugins must be an array of absolute paths');
  }

  const configPath = path.join(dir, 'opencode.json');
  // Scout Q1/Q2 use the bundled V2 package and settings, with a fixed key for D13/D14.
  const config = {
    providers: {
      anthropic: {
        package: '@opencode/ai/providers/anthropic',
        settings: { baseURL, apiKey: 'dummy' },
      },
    },
    share: 'disabled',
    autoupdate: false,
    ...(plugins === undefined ? {} : { plugins }),
  };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  const model = `anthropic/${modelId}${variant === undefined ? '' : `#${variant}`}`;
  return { configPath, model };
}
