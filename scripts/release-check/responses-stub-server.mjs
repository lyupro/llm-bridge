/** Serves the two Responses turns for the Plan_85 subscription probe's local rehearsal. */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import { json } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';

const HOST = '127.0.0.1';

function frame(type, payload) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
}

function streamTurn(res, hasFunctionCallOutput) {
  const id = `resp_${randomUUID()}`;
  const item = hasFunctionCallOutput
    ? {
        type: 'message',
        id: `msg_${randomUUID()}`,
        role: 'assistant',
        content: [{ type: 'output_text', text: 'DONE' }],
      }
    : {
        type: 'function_call',
        id: `fc_${randomUUID()}`,
        call_id: `call_${randomUUID()}`,
        name: 'exec_command',
        arguments: JSON.stringify({ cmd: 'git show HEAD:fixture.txt' }),
      };

  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(frame('response.created', { response: { id } }));
  res.write(frame('response.output_item.done', { item }));
  res.end(frame('response.completed', {
    response: { id, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } },
  }));
}

export async function startResponsesStub({ port = 0 } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('invalid port');
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const request = { method: req.method, path: req.url.split('?', 1)[0], hasFunctionCallOutput: false };
    requests.push(request);
    if (request.method === 'POST' && request.path === '/responses') {
      try {
        const { input } = await json(req);
        if (!Array.isArray(input)) throw new TypeError('missing input array');
        request.hasFunctionCallOutput = input.some((item) => item?.type === 'function_call_output');
      } catch {
        if (!res.destroyed) res.writeHead(400).end();
        return;
      }
      streamTurn(res, request.hasFunctionCallOutput);
      return;
    }

    req.resume();
    if (request.method === 'GET' && request.path === '/models') {
      // D46 uses the Codex catalog shape so the rehearsal keeps the bundled model definitions.
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"models":[]}');
    } else {
      res.writeHead(404).end();
    }
  });
  server.listen(port, HOST);
  await once(server, 'listening');

  let closing;
  return {
    baseUrl: `http://${HOST}:${server.address().port}`,
    requests,
    close() {
      closing ??= new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
      return closing;
    },
  };
}

async function main(args) {
  if (args.length && (args.length !== 2 || args[0] !== '--port' || !/^\d+$/.test(args[1]))) {
    process.stderr.write('Usage: node scripts/release-check/responses-stub-server.mjs [--port N]\n');
    process.exitCode = 2;
    return;
  }
  const { baseUrl, close } = await startResponsesStub({ port: args.length ? Number(args[1]) : 0 });
  const stop = () => close().catch(() => { process.exitCode = 1; });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.stdout.write(`${baseUrl}\n`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch(() => {
    process.stderr.write('Could not start the Responses stub\n');
    process.exitCode = 1;
  });
}
