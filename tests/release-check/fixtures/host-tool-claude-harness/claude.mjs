/** Emits offline Claude stream events around the real fixture and a stub bridge CLI. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
const env = process.env;
const cwd = process.cwd();
const config = env.CLAUDE_CONFIG_DIR ?? null;
const configDir = config ?? path.join(os.homedir(), '.claude');
const runs = env.LLM_BRIDGE_RUNS_ROOT;
const capture = env.HOST_TOOL_PROBE_CAPTURE_DIR;
const settingsIndex = argv.indexOf('--settings');
const settings = settingsIndex === -1 ? null : JSON.parse(readFileSync(argv[settingsIndex + 1], 'utf8'));
const caseId = path.basename(path.dirname(capture));
const version = '2.1.42';
const tool = 'mcp__plugin_llm-bridge-probe_bridge__run';
const id = `tool-use-${caseId}`;

appendFileSync(env.CLAUDE_HARNESS_ARGV, `${JSON.stringify({ argv, caseId, cwd, config, runs, capture,
  settings, configEntries: existsSync(configDir) ? readdirSync(configDir) : [],
  projectHasSettings: existsSync(path.join(cwd, '.claude')),
  denyWitness: env.HOST_TOOL_PROBE_DENY_WITNESS ?? null,
  stub: env.HOST_TOOL_PROBE_CLI, runFolders: readdirSync(runs),
})}\n`, 'utf8');

function node(script, input, childEnv = env) {
  const child = spawnSync(process.execPath, [script], { env: childEnv, cwd, input,
    encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  return child.stdout;
}

function simulateDetachedWorker() {
  const run = path.join(runs, 'project', 'offline-run');
  mkdirSync(run, { recursive: true });
  const worker = spawn(process.execPath, ['-e', `
    const fs = require('node:fs');
    setTimeout(() => fs.writeFileSync(process.argv[1], String(fs.existsSync(process.argv[2])), 'utf8'), 800);
  `, path.join(capture, 'worker-finished.txt'), cwd], { cwd, detached: true, windowsHide: true, stdio: 'ignore' });
  writeFileSync(path.join(run, 'status.json'), JSON.stringify({
    state: 'running', pid: worker.pid, started_at: new Date().toISOString(),
  }), 'utf8');
  worker.unref();
}

if (argv.length === 1 && argv[0] === '--version') {
  console.log(`${version} (Claude Code)`);
} else {
  const fixture = argv[argv.indexOf('--plugin-dir') + 1];
  const taskFile = argv.at(-1).split('The exact task_file is ').at(-1);
  assert.equal(taskFile, path.join(cwd, 'probe order.md'));
  const callInput = { role: 'codex-scout', task_file: taskFile };
  const event = (type, block) => ({ type, message: { content: [block] } });

  function callFixture() {
    const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run', arguments: callInput } };
    const stub = env.HOST_TOOL_PROBE_CLI ?? env.CLAUDE_HARNESS_INSTALLED_TEST_STUB;
    assert.ok(stub, 'The fixture must never use the installed bridge in this test.');
    return JSON.parse(node(path.join(fixture, 'server.mjs'), `${JSON.stringify(request)}\n`, {
      ...env, HOST_TOOL_PROBE_CLI: stub, HOST_TOOL_STUB_ARGV: path.join(capture, 'stub-argv.jsonl'),
    })).result;
  }

  let reply;
  if (caseId === 'R2') {
    const [{ matcher, hooks: [hook] }] = settings.hooks.PreToolUse;
    assert.equal(matcher, tool);
    const script = path.join(fixture, 'deny-hook.mjs');
    assert.equal(hook.type, 'command');
    assert.equal(hook.command, `node '${script.replaceAll('\\', '/').replaceAll("'", "'\\''")}'`);
    const deny = JSON.parse(node(script, JSON.stringify({
      hook_event_name: 'PreToolUse', tool_name: tool, tool_use_id: env.CLAUDE_HARNESS_BAD_WITNESS ? 'unrelated-call' : id,
      tool_input: callInput,
    }))).hookSpecificOutput;
    assert.deepEqual(deny, { hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: 'Plan_84 probe denied by PreToolUse.' });
    reply = { content: `Denied by hook: ${deny.permissionDecisionReason}`, isError: true };
    if (env.CLAUDE_HARNESS_ENTRY === caseId) mkdirSync(path.join(capture, 'attempt-unexpected'));
  } else {
    reply = callFixture();
    if (caseId === 'V') {
      assert.equal(reply.isError, false);
      if (env.CLAUDE_HARNESS_INSTALLED_TEST_STUB) simulateDetachedWorker();
      const text = env.CLAUDE_HARNESS_BYTE_DIFF ? 'Grüße\r\nПривет\r!' : 'Grüße\r\nПривет\r\n';
      reply.content = [{ type: 'text', text }];
    }
  }

  if (env.CLAUDE_HARNESS_LAUNCH === caseId) appendFileSync(path.join(capture, 'launches.jsonl'), '{}\n', 'utf8');
  if (env.CLAUDE_HARNESS_RUN_FOLDER === caseId) mkdirSync(path.join(runs, 'unexpected'));
  if (env.CLAUDE_HARNESS_RUN_FILE === caseId) writeFileSync(path.join(runs, 'unexpected.txt'), '', 'utf8');
  if (env.CLAUDE_HARNESS_MISSING_LOG === caseId) unlinkSync(path.join(capture, 'launches.jsonl'));
  if (env.CLAUDE_HARNESS_CHANGE_SETTINGS === caseId) writeFileSync(env.CLAUDE_HARNESS_REAL_SETTINGS, '{}', 'utf8');
  if (env.CLAUDE_HARNESS_REWRITE_CLAUDE_JSON === caseId) writeFileSync(path.join(os.homedir(), '.claude.json'), '{}', 'utf8');
  const sessionVersion = env.CLAUDE_HARNESS_MISMATCH === caseId ? '2.1.43' : version;
  for (const line of [
    { type: 'system', subtype: 'init', claude_code_version: sessionVersion, session_id: `session-${caseId}`, tools: [tool] },
    event('assistant', { type: 'tool_use', id, name: tool, input: callInput }),
    event('user', { type: 'tool_result', tool_use_id: id, is_error: reply.isError, content: reply.content }),
  ]) console.log(JSON.stringify(line));
}
