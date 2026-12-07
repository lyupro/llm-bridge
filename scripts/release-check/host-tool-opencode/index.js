/** Exposes the Plan_84 D6 bridge probe and its optional denial hook through the D7 OpenCode plugin API. */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCommandOnPath } from '../../../src/home/lib/command-path.mjs';
import { ORDER_AGENTS } from '../../../src/home/lib/order-schema.mjs';
import { unsafeForCmd } from '../../../src/home/lib/runner/codex-cmd.mjs';

const attemptScript = fileURLToPath(new URL('../host-tool-attempt.mjs', import.meta.url));
const toolName = 'run';

async function launch(argv, captureRoot) {
  // D7 runs the shared worker under Node, even when the host's executable is OpenCode itself.
  const searchEnv = process.platform === 'win32' ? { ...process.env, PATHEXT: '.EXE' } : process.env;
  const node = process.env.HOST_TOOL_PROBE_NODE ?? resolveCommandOnPath('node', searchEnv);
  if (!node) throw new Error('Node was not found on PATH; set HOST_TOOL_PROBE_NODE to the Node executable.');

  const capture = mkdtempSync(path.join(captureRoot, 'attempt-'));
  const worker = spawn(node, [attemptScript, capture, ...argv], {
    detached: true, windowsHide: true, stdio: 'ignore',
  });
  if (worker.pid !== undefined) {
    appendFileSync(path.join(captureRoot, 'pids.jsonl'), `${JSON.stringify({ role: 'attempt', pid: worker.pid })}\n`, 'utf8');
  }
  const [status, signal] = await once(worker, 'exit');
  if (status !== 0) throw new Error(`The attempt worker exited with ${signal ?? status}.`);

  const { exitCode, error } = JSON.parse(readFileSync(path.join(capture, 'result.json'), 'utf8'));
  if (error !== undefined) throw new Error(error);
  const content = readFileSync(path.join(capture, 'stdout.txt'), 'utf8');
  if (exitCode !== 0) throw new Error(`The llm-bridge CLI exited with ${exitCode ?? 'no exit code'}.\n${content}`);
  return { content };
}

async function execute(input) {
  const { role, task_file: taskFile } = input ?? {};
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

  return launch(argv, captureRoot);
}

export default {
  id: 'plan84.probe',
  async setup(ctx) {
    const captureRoot = process.env.HOST_TOOL_PROBE_CAPTURE_DIR;
    if (captureRoot && statSync(captureRoot, { throwIfNoEntry: false })?.isDirectory()) {
      // D11 arbiter pre-mortem 3 requires launch evidence independent of the log.
      // Recording the host at plugin load also lets the quiet wait track its exit.
      const witness = { role: 'host', pid: process.pid, argv: process.argv };
      appendFileSync(path.join(captureRoot, 'pids.jsonl'), JSON.stringify(witness) + '\n', 'utf8');
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: toolName,
        description: 'Validate an order document and run the installed llm-bridge CLI.',
        input: {
          type: 'object',
          properties: {
            role: { type: 'string', enum: ORDER_AGENTS },
            task_file: { type: 'string' },
          },
          required: ['role', 'task_file'],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute,
      });
    });

    const witness = process.env.HOST_TOOL_PROBE_DENY_WITNESS;
    if (witness) {
      await ctx.tool.hook('execute.before', (event) => {
        if (event.tool !== toolName) return;
        appendFileSync(witness, `${JSON.stringify({ tool: event.tool, id: event.id })}\n`, 'utf8');
        throw new Error('Plan_84 probe denied by execute.before.');
      });
    }
  },
};
