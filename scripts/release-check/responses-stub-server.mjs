/** Serves the two Responses turns for the Plan_85 subscription probe's local rehearsal. */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import { json } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import { constants, createGzip, createZstdCompress } from 'node:zlib';

const HOST = '127.0.0.1';
const COMPRESSORS = new Map([
  ['gzip', { create: createGzip, flush: constants.Z_SYNC_FLUSH }],
  ['zstd', { create: createZstdCompress, flush: constants.ZSTD_e_flush }],
]);
const CONTENT_TYPES = new Map([
  ['sse', 'text/event-stream'],
  ['missing', null],
  ['json', 'application/json'],
]);

function acceptsCoding(header, coding) {
  return header?.split(',').some((entry) => {
    const [name, ...parameters] = entry.split(';');
    return name.trim().toLowerCase() === coding &&
      !parameters.some((parameter) => /^q\s*=\s*0(?:\.0*)?$/i.test(parameter.trim()));
  });
}

function frame(type, payload) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
}

function streamTurn(res, { hasFunctionCallOutput, coding }, { holdOpen, contentType }) {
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

  // D49 rehearses Codex backend parity by varying the header while keeping the SSE body.
  const headers = {};
  const mediaType = CONTENT_TYPES.get(contentType);
  if (mediaType !== null) headers['content-type'] = mediaType;
  const compression = COMPRESSORS.get(coding);
  if (compression) headers['content-encoding'] = coding;
  res.writeHead(200, headers);
  const output = compression ? compression.create() : res;
  if (compression) {
    output.once('error', () => res.destroy());
    res.once('close', () => output.destroy());
    output.pipe(res);
  }

  const events = [
    frame('response.created', { response: { id } }),
    frame('response.output_item.done', { item }),
    frame('response.completed', { response: { id, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } }),
  ];
  // D48 needs decodable SSE without compressor EOF so the client can close after the terminal event.
  for (const event of events) {
    output.write(event);
    if (compression) output.flush(compression.flush);
  }
  if (!holdOpen) output.end();
}

export async function startResponsesStub({ port = 0, coding = 'identity', holdOpen = false, contentType = 'sse' } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('invalid port');
  if (coding !== 'identity' && !COMPRESSORS.has(coding)) throw new RangeError('invalid coding');
  if (!CONTENT_TYPES.has(contentType)) throw new RangeError('invalid contentType');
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
      if (res.destroyed) return;
      request.coding = acceptsCoding(req.headers['accept-encoding'], coding) ? coding : 'identity';
      streamTurn(res, request, { holdOpen, contentType });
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

function parseArgs(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const value = args[i + 1];
    if (flag === '--hold-open' && options.holdOpen === undefined) {
      options.holdOpen = true;
    } else if (flag === '--port' && options.port === undefined && value !== undefined && /^\d+$/.test(value)) {
      options.port = Number(value);
      i++;
    } else if (flag === '--coding' && options.coding === undefined && (value === 'identity' || COMPRESSORS.has(value))) {
      options.coding = value;
      i++;
    } else if (flag === '--content-type' && options.contentType === undefined && CONTENT_TYPES.has(value)) {
      options.contentType = value;
      i++;
    } else {
      return null;
    }
  }
  return options;
}

async function main(args) {
  const options = parseArgs(args);
  if (!options) {
    process.stderr.write('Usage: node scripts/release-check/responses-stub-server.mjs [--port N] [--coding identity|gzip|zstd] [--hold-open] [--content-type sse|missing|json]\n');
    process.exitCode = 2;
    return;
  }
  const { baseUrl, close } = await startResponsesStub(options);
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
