/** OW-136: a 2.1.347 transcript with service records before the order is gated by the real decision and the real hook. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { canonicalRunCommand } from '../src/home/lib/dispatcher-command.mjs';
import { decidePreToolUse, gateOrder, HANDBACK_TOOL } from '../src/home/lib/dispatcher-gate.mjs';
import { orderDiagnosticMessage } from '../src/home/lib/order-diagnostics.mjs';
import { makeTempTree, removeTempTree } from './temp-tree.mjs';

const GATE = path.join(path.resolve(fileURLToPath(new URL('..', import.meta.url))), 'src', 'home', 'hooks', 'dispatcher-gate.mjs');
const ORDER = 'task file: C:/abs/task.md';
const COMMAND = canonicalRunCommand('codex-build', ORDER).command;
const ACTION = orderDiagnosticMessage('next-action', { variant: 'dispatcher-transcript-unreadable' });

const queued = { type: 'attachment', uuid: 'u0', isMeta: true, version: '2.1.347',
  attachment: { type: 'queued_command', isMeta: true, prompt: ORDER } };
const user = (content, extra = {}) => ({ type: 'user', message: { role: 'user', content }, ...extra });
const reminder = user('<system-reminder>service</system-reminder>', { isMeta: true });

function identity(root, records) {
  const agentPath = path.join(root, 'session-136', 'subagents', 'agent-a136.jsonl');
  fs.mkdirSync(path.dirname(agentPath), { recursive: true });
  fs.writeFileSync(agentPath, records.map((record) => `${JSON.stringify(record)}\n`).join(''));
  return { transcript_path: path.join(root, 'parent.jsonl'), session_id: 'session-136', agent_id: 'a136', agent_type: 'codex-build' };
}

function withRoot(work) {
  const root = makeTempTree('bridge-leading-records-');
  try {
    return work(root);
  } finally {
    removeTempTree(root);
  }
}

test('gateOrder yields the canonical command behind leading service records', () => withRoot((root) => {
  assert.equal(gateOrder(identity(root, [queued, user(ORDER, { parentUuid: 'u0' }), reminder])).command, COMMAND);
}));

test('gateOrder refuses a first real user message that is not an order, however the later ones read', () => withRoot((root) => {
  const order = gateOrder(identity(root, [queued, user('please do something'), user(ORDER)]));
  assert.equal(order.command, undefined);
  assert.ok(order.refusal, 'a refusal is expected');
}));

test('an unreadable transcript names skipped types and host version, ends with one Action row, and reaches both texts', () => withRoot((root) => {
  const order = gateOrder(identity(root, [queued, reminder, { type: 'assistant', message: { content: 'hi' } }]));
  assert.match(order.refusal, /^the order could not be read from the agent transcript .*agent-a136\.jsonl; records skipped before the first message: attachment, user:meta; host version 2\.1\.347\n/);
  assert.equal(order.refusal.split('\n').at(-1), ACTION);
  assert.equal(order.refusal.split('\n').filter((line) => line.startsWith('Action: ')).length, 1);
  const bash = decidePreToolUse({ payload: { tool_name: 'Bash' }, order, state: {} });
  assert.equal(bash.kind, 'deny');
  assert.ok(bash.reason.includes(ACTION), 'the in-hook denial must carry the Action row');
  const handback = decidePreToolUse({ payload: { tool_name: HANDBACK_TOOL }, order, state: {} });
  assert.equal(handback.message, `FAIL — dispatcher gate: ${order.refusal}`);
  assert.ok(handback.message.endsWith(ACTION));
}));

test('a missing transcript refuses with the Action row and no skipped types', () => withRoot((root) => {
  const payload = { transcript_path: path.join(root, 'parent.jsonl'), session_id: 's', agent_id: 'a', agent_type: 'codex-build' };
  const order = gateOrder(payload);
  assert.doesNotMatch(order.refusal, /skipped|host version/);
  assert.ok(order.refusal.endsWith(ACTION));
}));

test('the real dispatcher-gate hook lets the canonical command pass on a 2.1.347-shaped transcript', () => withRoot((root) => {
  const ids = identity(root, [queued, user(ORDER, { parentUuid: 'u0' }), reminder]);
  const run = (toolName, toolInput) => {
    const result = spawnSync(process.execPath, [GATE], {
      input: JSON.stringify({ ...ids, hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: toolInput }),
      encoding: 'utf8',
      env: { ...process.env, LLM_BRIDGE_HOME: path.join(root, 'home') },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null;
  };
  assert.equal(run('Bash', { command: COMMAND }), null, 'the canonical command passes silently');
  const denied = run('Bash', { command: 'cat C:/abs/task.md' });
  assert.equal(denied.permissionDecision, 'deny');
  assert.ok(denied.permissionDecisionReason.includes(COMMAND));
  assert.doesNotMatch(denied.permissionDecisionReason, /could not be read/);
}));
