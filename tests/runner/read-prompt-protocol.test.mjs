import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { orderRuleMessage } from '../../src/home/lib/order-rules.mjs';
import { READ_PROMPT_PROTOCOL } from '../../src/home/lib/runner/git-read-prompt.mjs';
import { buildLaunchSnapshot } from '../../src/home/lib/runner/launch-snapshot.mjs';
import { readResumeInputs } from '../../src/home/lib/runner/resume-inputs.mjs';
import { workerOrder } from '../../src/home/lib/runner/worker-order.mjs';
import { expectedReadPromptProtocolReasons } from '../order-guard/expected-data.mjs';
import { withTempTree } from '../temp-tree.mjs';

const THREAD = '12345678-1234-1234-1234-123456789abc';
const task = '# Frozen task\n';
const profile = { model: '', effort: 'high', speed: '' };

function snapshotInput(root, agent) {
  return {
    opts: { agent, phase: 'default', orderId: 'protocol-order', scopePatterns: [], scopeNewPatterns: [], questions: [] },
    taskText: 'Check the prompt protocol.', repoRoot: root, isGitRepo: false, runDir: path.join(root, 'next'),
    isolationFlags: [], conventions: '', reviewScope: null, platform: process.platform,
    runEnv: { models: {}, budgets: { scout: { default: 10 }, build: { default: 25 }, review: { default: 10 } } },
    recoveryBrake: { key: 'LLM_BRIDGE_AUTO_RECOVERY', value: 'off', source: 'env' },
  };
}

function writeParent(root, agent, protocolFields) {
  const files = {
    'status.json': JSON.stringify({ agent, phase: 'default', slug: 'protocol-run', order_id: 'protocol-order',
      repo: root, task_hash: 'frozen-hash' }),
    'worker.json': JSON.stringify({ profile, ...protocolFields }),
    'events.jsonl': `${JSON.stringify({ type: 'thread.started', thread_id: THREAD })}\n`,
    'task-original.md': task,
    'schema.json': '{}',
    'scope.txt': 'Frozen review scope\n',
  };
  for (const [file, contents] of Object.entries(files)) fs.writeFileSync(path.join(root, file), contents, 'utf8');
}

for (const [agent, protocol] of [['codex-scout', READ_PROMPT_PROTOCOL], ['codex-build', null]]) {
  test(`fresh ${agent} worker order records the prompt protocol`, async () => {
    await withTempTree('read-prompt-order-', (root) => {
      const snapshot = buildLaunchSnapshot(snapshotInput(root, agent));
      assert.equal(workerOrder(snapshot.workerOrder).read_prompt_protocol, protocol);
    });
  });
}

for (const protocol of [undefined, 0, '1', READ_PROMPT_PROTOCOL + 1, READ_PROMPT_PROTOCOL]) {
  test(`read-only replay requires the current integer prompt protocol (${JSON.stringify(protocol)})`, async () => {
    await withTempTree('read-prompt-replay-', (root) => {
      writeParent(root, 'codex-review', { read_prompt_protocol: protocol });
      const result = readResumeInputs(root);
      if (protocol === READ_PROMPT_PROTOCOL) {
        assert.equal(result.ok, true);
        assert.equal(result.inputs.read_prompt_protocol, protocol);
        return;
      }
      assert.deepEqual(result, { ok: false, reasons: expectedReadPromptProtocolReasons });
    });
  });
}

test('a build parent can still replay without a read prompt protocol', async () => {
  await withTempTree('read-prompt-build-', (root) => {
    writeParent(root, 'codex-build', {});
    assert.equal(readResumeInputs(root).ok, true);
  });
});

test('the manual resume refusal explains how to start a new protected run', async () => {
  await withTempTree('read-prompt-refusal-', (root) => {
    writeParent(root, 'codex-review', {});
    const { reasons } = readResumeInputs(root);
    const message = orderRuleMessage('resume-grant-usable', { violation: 'inputs-unusable', run: 'parent', reasons });
    assert.match(message, /cannot be replayed: prompt-predates-git-read\./);
    assert.match(message, /A retry: grant repeats it on a fresh thread\./);
  });
});

test('a manual resume order preserves the protocol and task from the admitted parent', async () => {
  await withTempTree('read-prompt-manual-resume-', (root) => {
    writeParent(root, 'codex-review', { read_prompt_protocol: READ_PROMPT_PROTOCOL });
    const result = readResumeInputs(root);
    assert.equal(result.ok, true);
    const snapshot = buildLaunchSnapshot({
      ...snapshotInput(root, 'codex-review'), resumedFrom: 'parent', resumeInputs: result.inputs,
      situationKind: 'evidence-unknown',
    });
    assert.equal(workerOrder(snapshot.workerOrder).read_prompt_protocol, result.inputs.read_prompt_protocol);
    assert.equal(snapshot.files.find(({ name }) => name === 'task-original.md').bytes.toString('utf8'), task);
  });
});
