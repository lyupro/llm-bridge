import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CODEX_HOOK_DEFINITIONS } from '../../src/home/lib/codex-host/hook-definitions.mjs';
import { HOOK_DEFINITIONS } from '../../src/home/lib/hook-definitions.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';

const HOOK = new URL('../../src/home/hooks/codex-pre-tool-use.mjs', import.meta.url);
const HOOK_ENTRY = new URL('../../src/home/lib/hook-entry.mjs', import.meta.url);
const RUN = 'llm-bridge run --agent codex-scout --task-file /tmp/t.md';

function payload(command, toolName = 'Bash') {
  return JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: { command },
    cwd: process.cwd(),
  });
}

function invoke(input, args = [fileURLToPath(HOOK)]) {
  const result = spawnSync(process.execPath, args, { input, encoding: 'utf8' });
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

test('a recognized run is refused until Codex launch admission is enabled', () => {
  const reason = assertDeny(invoke(payload(RUN)));
  assert.match(reason, /launches from a Codex window are not enabled yet \(Plan_85 A2c1c\)/);
  assert.ok(reason.endsWith(`\n${orderDiagnosticMessage('next-action', { variant: 'runner-fault' })}`));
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

test('runHook dispatches the Codex hook', () => {
  const script = `
    import { runHook } from ${JSON.stringify(HOOK_ENTRY.href)};
    process.exitCode = await runHook('codex-pre-tool-use');
  `;
  const reason = assertDeny(invoke(payload(RUN), ['--input-type=module', '--eval', script]));
  assert.match(reason, /not enabled yet/);
});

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
