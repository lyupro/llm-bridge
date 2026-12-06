/** Validates the Plan_84 D6 order and records the CLI attempt independently of the host process. */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, closeSync, openSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from '../../src/home/lib/runner/args.mjs';
import { codexSpawnSpec } from '../../src/home/lib/runner/codex-cmd.mjs';
import { settleTaskInput } from '../../src/home/lib/runner/task-input.mjs';

function cliSpec(argv) {
  const stub = process.env.HOST_TOOL_PROBE_CLI;
  if (stub !== undefined) {
    if (!statSync(stub, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('HOST_TOOL_PROBE_CLI must name an existing Node script.');
    }
    return { command: process.execPath, args: [stub, ...argv], options: {} };
  }
  if (process.platform !== 'win32') return { command: 'llm-bridge', args: argv, options: {} };
  const spec = codexSpawnSpec(argv);
  // D6 shares the npm shim quoting with Codex, changing only the executable token.
  spec.args[3] = spec.args[3].replace(/^"codex /, '"llm-bridge ');
  return spec;
}

async function launch(capture, argv) {
  // The runner reads fd 0 even with --task-file, so the host gives this worker empty stdin.
  settleTaskInput(parseArgs(argv.slice(1)));
  const { command, args, options } = cliSpec(argv);
  const cwd = process.cwd();
  const descriptors = [];
  try {
    const stdout = openSync(path.join(capture, 'stdout.txt'), 'wx');
    descriptors.push(stdout);
    const stderr = openSync(path.join(capture, 'stderr.txt'), 'wx');
    descriptors.push(stderr);
    const launches = openSync(path.join(capture, '..', 'launches.jsonl'), 'a');
    descriptors.push(launches);
    let exitCode = null;
    try {
      const child = spawn(command, args, {
        ...options, cwd, detached: true, windowsHide: true, stdio: ['ignore', stdout, stderr],
      });
      if (child.pid !== undefined) {
        appendFileSync(path.join(capture, '..', 'pids.jsonl'), `${JSON.stringify({ role: 'bridge', pid: child.pid })}\n`, 'utf8');
      }
      [exitCode] = await once(child, 'exit');
    } finally {
      appendFileSync(launches, `${JSON.stringify({ argv, cwd, exitCode })}\n`, 'utf8');
    }
    return { exitCode };
  } finally {
    for (const descriptor of descriptors) closeSync(descriptor);
  }
}

const [capture, ...argv] = process.argv.slice(2);
let result;
try {
  result = await launch(capture, argv);
} catch (error) {
  result = { error: error.message };
}
writeFileSync(path.join(capture, 'result.json'), JSON.stringify(result), 'utf8');
