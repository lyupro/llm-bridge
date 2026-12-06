/** Exposes the installed llm-bridge CLI and its verbatim stdout through the Plan_84 D6 MCP probe. */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { ORDER_AGENTS } from '../../../src/home/lib/order-schema.mjs';
import { unsafeForCmd } from '../../../src/home/lib/runner/codex-cmd.mjs';

const { name, version } = JSON.parse(readFileSync(new URL('./.claude-plugin/plugin.json', import.meta.url), 'utf8'));
const attemptScript = fileURLToPath(new URL('../host-tool-attempt.mjs', import.meta.url));
const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const tools = [{
  name: 'run',
  description: 'Validate an order document and run the installed llm-bridge CLI.',
  inputSchema: {
    type: 'object',
    properties: {
      role: { type: 'string', enum: ORDER_AGENTS },
      task_file: { type: 'string', description: 'Absolute path to the order document.' },
    },
    required: ['role', 'task_file'],
  },
}];

const resultText = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });

async function launch(argv, captureRoot) {
  const capture = mkdtempSync(path.join(captureRoot, 'attempt-'));
  // D6 keeps the checker off MCP stdin and lets the worker finish its launch record after server exit.
  const worker = spawn(process.execPath, [attemptScript, capture, ...argv], {
    detached: true, windowsHide: true, stdio: 'ignore',
  });
  const [status, signal] = await once(worker, 'exit');
  if (status !== 0) throw new Error(`The attempt worker exited with ${signal ?? status}.`);
  const { exitCode, error } = JSON.parse(readFileSync(path.join(capture, 'result.json'), 'utf8'));
  if (error !== undefined) return resultText(error, true);
  return resultText(readFileSync(path.join(capture, 'stdout.txt'), 'utf8'), exitCode !== 0);
}

async function runTool(input) {
  const { role, task_file: taskFile } = input ?? {};
  try {
    if (!ORDER_AGENTS.includes(role)) throw new Error('Unknown dispatcher role.');
    if (typeof taskFile !== 'string' || !path.isAbsolute(taskFile)) {
      throw new Error('task_file must be an absolute path.');
    }
    if (!statSync(taskFile, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('task_file must be an existing file.');
    }
    const argv = ['run', '--agent', role, '--task-file', taskFile];
    if (process.platform === 'win32' && unsafeForCmd(argv) !== undefined) {
      throw new Error('Arguments containing % or " are unsafe for cmd.exe.');
    }
    const captureRoot = process.env.HOST_TOOL_PROBE_CAPTURE_DIR;
    if (!captureRoot || !statSync(captureRoot, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('HOST_TOOL_PROBE_CAPTURE_DIR must name an existing directory.');
    }

    return await launch(argv, captureRoot);
  } catch (error) {
    return resultText(error.message, true);
  }
}

async function dispatch(request) {
  const id = request?.id ?? null;
  const error = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    return error(-32600, 'Invalid Request');
  }
  if (!Object.hasOwn(request, 'id')) return;

  let result;
  switch (request.method) {
    case 'initialize': {
      const requested = request.params?.protocolVersion;
      result = {
        protocolVersion: protocolVersions.includes(requested) ? requested : protocolVersions[0],
        capabilities: { tools: {} },
        serverInfo: { name, version },
      };
      break;
    }
    case 'tools/list':
      result = { tools };
      break;
    case 'tools/call':
      result = request.params?.name === 'run'
        ? await runTool(request.params.arguments)
        : resultText('Unknown tool.', true);
      break;
    default:
      return error(-32601, 'Method not found');
  }
  return { jsonrpc: '2.0', id, result };
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    process.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' },
    })}\n`);
    continue;
  }
  const response = await dispatch(request);
  if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
}
