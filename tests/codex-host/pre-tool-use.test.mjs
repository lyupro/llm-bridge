import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CODEX_HOOK_DEFINITIONS } from '../../src/home/lib/codex-host/hook-definitions.mjs';
import { classifyShellCall } from '../../src/home/lib/codex-host/shell-call.mjs';
import { HOOK_DEFINITIONS } from '../../src/home/lib/hook-definitions.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { withTempTree } from '../temp-tree.mjs';

const HOOK = new URL('../../src/home/hooks/codex-pre-tool-use.mjs', import.meta.url);
const HOOK_ENTRY = new URL('../../src/home/lib/hook-entry.mjs', import.meta.url);
const RUN = 'llm-bridge run --agent codex-scout --task-file /tmp/t.md';
const D25_REASON = 'Bridge launches from a Codex window are not enabled until Plan_85 D25 provides a trusted session boundary.\n'
  + orderDiagnosticMessage('next-action', { variant: 'runner-fault' });

function runCommand(taskFile) {
  return `llm-bridge run --agent codex-scout --task-file "${taskFile.split(path.sep).join('/')}"`;
}

function payload(command, toolName = 'Bash', cwd = process.cwd()) {
  return JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: { command },
    cwd,
  });
}

function invoke(input, args = [fileURLToPath(HOOK)], env = process.env) {
  const result = spawnSync(process.execPath, args, { input, encoding: 'utf8', env });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return result.stdout;
}

function assertDeny(stdout) {
  const lines = stdout.split(/\r?\n/);
  assert.equal(lines.length, 2);
  assert.equal(lines[1], '');
  assert.doesNotMatch(stdout, /updatedInput/);

  const answer = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(answer), ['hookSpecificOutput']);
  const output = answer.hookSpecificOutput;
  assert.deepEqual(Object.keys(output).sort(), ['hookEventName', 'permissionDecision', 'permissionDecisionReason']);
  assert.equal(output.hookEventName, 'PreToolUse');
  assert.equal(output.permissionDecision, 'deny');
  assert.match(output.permissionDecisionReason, /\nAction: [^\n]+$/);
  return output.permissionDecisionReason;
}

test('unrelated Bash commands and non-Bash tools pass silently', () => {
  assert.equal(invoke(payload('echo hi')), '');
  assert.equal(invoke(payload(RUN, 'PowerShell')), '');
});

test('a recognized run with a missing task file receives the fixed D25 denial', () => withTempTree('hook-missing-order-', (dir) => {
  const taskFile = path.join(dir, 'missing.md');
  assert.equal(assertDeny(invoke(payload(runCommand(taskFile)))), D25_REASON);
}));

test('a readable valid order receives the fixed D25 denial without exposing its path or contents', () => withTempTree('hook-valid-order-', (dir) => {
  const repo = path.join(dir, 'repo');
  const runsRoot = path.join(dir, 'runs');
  const taskFile = path.join(repo, 'order.md').split(path.sep).join('/');
  const sentinel = 'D25 task contents sentinel';
  execFileSync('git', ['init', '--quiet', repo]);
  fs.writeFileSync(taskFile, [
    'order id: 2026-02-03_hook-scout', `repository: ${repo}`, 'slug: 2026-02-03_hook-scout', '',
    'Inspect how this repository stores its conventions.', sentinel, '',
    '## Questions', '', '1. [context-only] Where are the conventions stored?', '',
  ].join('\n'), 'utf8');
  const stdout = invoke(payload(runCommand(taskFile), 'Bash', repo), undefined, {
    ...process.env, LLM_BRIDGE_RUNS_ROOT: runsRoot,
  });
  assert.equal(assertDeny(stdout), D25_REASON);
  assert.ok(!stdout.includes(taskFile));
  assert.ok(!stdout.includes(sentinel));
  assert.equal(fs.existsSync(runsRoot), false);
}));

test('a recognized UNC task path receives the fixed D25 denial without exposing the path', () => {
  let command = String.raw`llm-bridge run --agent codex-scout --task-file "\\\\host\\share\\t.md"`;
  let call = classifyShellCall(command);
  // Use the forward-slash UNC form when the classifier rejects backslash paths.
  if (call.kind !== 'bridge-run') {
    command = runCommand('//host/share/t.md');
    call = classifyShellCall(command);
  }
  assert.equal(call.kind, 'bridge-run');
  const stdout = invoke(payload(command));
  assert.equal(assertDeny(stdout), D25_REASON);
  assert.ok(!stdout.includes(JSON.stringify(call.taskFile).slice(1, -1)));
});

test('the D25 hook has no order evaluation or launch imports', () => {
  const source = fs.readFileSync(HOOK, 'utf8');
  assert.doesNotMatch(source, /['"`](?:[^'"`]*\/)?(?:order-check|order-evaluation|prepare-launch)\.mjs['"`]/);
  assert.doesNotMatch(source, /['"`](?:[^'"`]*\/)?runner\/(?!args\.mjs['"`])[^'"`]+['"`]/);
});

test('a compound bridge call is refused with the single-command form', () => {
  const reason = assertDeny(invoke(payload(`cd x && ${RUN}`)));
  assert.match(reason, /compound shell command/);
  assert.match(reason, /llm-bridge run --agent <codex-role> --task-file <absolute path> as a single command with nothing before or after it\./);
  assert.ok(reason.endsWith(`\n${orderDiagnosticMessage('next-action', { variant: 'usage' })}`));
});

test('invalid JSON is refused', () => {
  assert.match(assertDeny(invoke('{invalid')), /invalid JSON/);
});

test('missing and non-string commands are refused', () => {
  for (const command of [undefined, 42]) {
    assert.match(assertDeny(invoke(payload(command))), /requires a string tool_input\.command/);
  }
});

test('a command without a usable tool name is refused', () => {
  assert.match(assertDeny(invoke(payload(RUN, null))), /requires a string tool_name/);
});

test('an exception reading stdin is refused', () => {
  const script = `
    import fs from 'node:fs';
    const readFileSync = fs.readFileSync;
    fs.readFileSync = (file, ...args) => {
      if (file === 0) throw new Error('test stdin read error');
      return readFileSync(file, ...args);
    };
    await import(${JSON.stringify(HOOK.href)});
  `;
  const reason = assertDeny(invoke(payload(RUN), ['--input-type=module', '--eval', script]));
  assert.match(reason, /test stdin read error/);
});

test('runHook dispatches the Codex hook', () => withTempTree('hook-dispatch-order-', (dir) => {
  const script = `
    import { runHook } from ${JSON.stringify(HOOK_ENTRY.href)};
    process.exitCode = await runHook('codex-pre-tool-use');
  `;
  const taskFile = path.join(dir, 'missing.md');
  const reason = assertDeny(invoke(payload(runCommand(taskFile)), ['--input-type=module', '--eval', script]));
  assert.equal(reason, D25_REASON);
}));

test('Codex hook definitions are frozen and separate from Claude hook definitions', () => {
  assert.deepEqual(CODEX_HOOK_DEFINITIONS, [
    { name: 'codex-pre-tool-use', event: 'PreToolUse', matcher: '^Bash$', file: 'codex-pre-tool-use.mjs' },
  ]);
  assert.ok(Object.isFrozen(CODEX_HOOK_DEFINITIONS));
  assert.ok(Object.isFrozen(CODEX_HOOK_DEFINITIONS[0]));
  assert.ok(!HOOK_DEFINITIONS.some(({ name }) => name === 'codex-pre-tool-use'));
  const names = [...HOOK_DEFINITIONS, ...CODEX_HOOK_DEFINITIONS].map(({ name }) => name);
  assert.equal(new Set(names).size, names.length);
});
