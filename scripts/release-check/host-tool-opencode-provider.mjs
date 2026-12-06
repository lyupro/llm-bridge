/** Serves the scripted Chat Completions exchange for the Plan_84 D9 rehearsal. */
import { once } from 'node:events';
import { stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';

const loopback = '127.0.0.1';
const completionsPath = '/v1/chat/completions';

function sendError(response, status, code) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ error: { code } }));
}

function writeChunk(response, delta, finishReason) {
  const chunk = { choices: [{ index: 0, delta, finish_reason: finishReason }] };
  response.write(`data: ${JSON.stringify(chunk)}\n\n`);
}

export async function startScriptedProvider({
  toolName = 'run', callId = 'call_1', toolArguments, finalText, titleText = 'Plan84 rehearsal', mode,
}) {
  const args = JSON.stringify(toolArguments);
  if (args === undefined) throw new TypeError('toolArguments must be JSON serializable');
  if (mode !== 'hang' && typeof finalText !== 'string') {
    throw new TypeError('finalText must be a string');
  }

  const requests = [];
  const openResponses = new Set();
  const server = createServer(async (request, response) => {
    // D9 teardown needs to close the listener promptly, including after an interrupted turn.
    response.setHeader('Connection', 'close');
    openResponses.add(response);
    response.once('close', () => openResponses.delete(response));
    const record = {
      method: request.method,
      path: request.url,
      authorizationPresent: request.headers.authorization !== undefined,
      body: null,
      kind: 'mismatch',
    };
    requests.push(record);

    const chunks = [];
    try {
      for await (const chunk of request) chunks.push(chunk);
    } catch {
      response.destroy();
      return;
    }
    if (response.writableEnded || response.destroyed) return;

    let parsed = false;
    try {
      record.body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      parsed = true;
    } catch {
      // D9 records parsed requests without retaining malformed raw bodies.
    }
    if (record.method !== 'POST' || record.path !== completionsPath) {
      sendError(response, 404, 'not-found');
      return;
    }
    const mismatch = (code) => {
      record.mismatch = code;
      sendError(response, 400, code);
    };
    if (!parsed) return mismatch('invalid-json');

    const { messages, tools } = record.body ?? {};
    if (!Array.isArray(messages)) return mismatch('unexpected-request');

    const hasToolResult = messages.some((message) => message?.role === 'tool');
    const systemContent = messages.find((message) => message?.role === 'system')?.content;
    // S4c1 observed OpenCode 2.4.5 asking for a session title without a tool catalog.
    if (!hasToolResult && !Object.hasOwn(record.body, 'tools') &&
        typeof systemContent === 'string' && systemContent.startsWith('You name conversations')) {
      record.kind = 'title';
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      writeChunk(response, { content: titleText });
      writeChunk(response, {}, 'stop');
    } else if (!hasToolResult) {
      if (!Array.isArray(tools) || !tools.some((tool) =>
        tool?.type === 'function' && tool.function?.name === toolName)) {
        return mismatch('missing-tool');
      }
      record.kind = 'tool-call';
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      // D9 Q4 uses separate name and arguments chunks so the adapter can assemble the call.
      writeChunk(response, { tool_calls: [{
        index: 0, id: callId, type: 'function', function: { name: toolName, arguments: '' },
      }] });
      writeChunk(response, { tool_calls: [{ index: 0, function: { arguments: args } }] });
      writeChunk(response, {}, 'tool_calls');
    } else {
      // D9 needs evidence that the tool result belongs to this call before completing the turn.
      const assistantCall = messages.some((message) => message?.role === 'assistant' &&
        Array.isArray(message.tool_calls) && message.tool_calls.some((call) => call?.id === callId));
      const toolResult = messages.find((message) =>
        message?.role === 'tool' && message.tool_call_id === callId);
      if (!assistantCall || !toolResult) return mismatch('unexpected-request');
      record.kind = 'continuation';
      record.toolContent = toolResult.content;
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (mode === 'hang') {
        // D9 interruption needs a response that has started and cannot finish before teardown.
        response.flushHeaders();
        return;
      }
      writeChunk(response, { content: finalText });
      writeChunk(response, {}, 'stop');
    }
    response.end('data: [DONE]\n\n');
  });

  // Plan_84 D9 keeps the rehearsal on numeric loopback, with no configurable bind address.
  await once(server.listen(0, loopback), 'listening');
  const { port } = server.address();
  let closing;
  return {
    baseURL: `http://${loopback}:${port}/v1`,
    port,
    requests,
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

export async function writeRehearsalConfig(dir, { baseURL, providerId, modelId, plugins }) {
  const validId = /^[a-z0-9][a-z0-9-]*$/u;
  if (typeof providerId !== 'string' || !validId.test(providerId)) {
    throw new TypeError('Invalid providerId');
  }
  if (typeof modelId !== 'string' || !validId.test(modelId)) {
    throw new TypeError('Invalid modelId');
  }
  // D9 keeps every rehearsal request on numeric loopback, so the config cannot name another host.
  if (typeof baseURL !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+\/v1$/u.test(baseURL)) {
    throw new TypeError('baseURL must be http://127.0.0.1:<port>/v1');
  }
  if (plugins !== undefined) {
    if (!Array.isArray(plugins)) throw new TypeError('plugins must be an array');
    plugins = [...plugins];
    for (const directory of plugins) {
      const message = 'Each plugin must be an absolute path to an existing directory';
      if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new TypeError(message);
      const info = await stat(directory).catch((error) => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        return null;
      });
      if (!info?.isDirectory()) throw new TypeError(message);
    }
  }

  const configPath = path.join(dir, 'opencode.json');
  // Plan_84 D9 selects the bundled adapter with a fixed fake key and an explicit model.
  const config = {
    provider: {
      [providerId]: {
        npm: '@ai-sdk/openai-compatible',
        options: { baseURL, apiKey: 'dummy' },
        models: { [modelId]: { name: modelId, tool_call: true } },
      },
    },
    share: 'disabled',
    autoupdate: false,
    ...(plugins === undefined ? {} : { plugins }),
  };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return { configPath, model: `${providerId}/${modelId}` };
}
