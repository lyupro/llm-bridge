import assert from 'node:assert/strict';
import { appendFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { rehearseOpenCode } from '../../scripts/release-check/host-tool-opencode-rehearsal.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const stub = fileURLToPath(new URL('./fixtures/host-tool-opencode/fake-opencode.mjs', import.meta.url));
const refusalSessionId = 'ses_rehearsal_refusal';

async function rehearse(overrides) {
  const tree = makeTempTree('oc-rehearsal-interrupt-');
  const roots = {};
  const verdict = await rehearseOpenCode({
    onCase: (root, role) => { roots[role] = root; },
    test: { stub, tree, version: '2.4.5', database: true, nativeLog: true, ...overrides },
  });
  return { verdict, roots };
}

function changeMessageType(dataRoot, sessionId, value) {
  const db = new DatabaseSync(path.join(dataRoot, 'opencode', 'opencode.db'));
  try {
    const { changes } = db.prepare(`
      UPDATE session_message SET type = ?
      WHERE id = (SELECT id FROM session_message WHERE session_id = ? ORDER BY seq LIMIT 1)
    `).run(value, sessionId);
    assert.equal(changes, 1);
  } finally {
    db.close();
  }
}

test('fails interruption when the turn never reports a session', async () => {
  const { verdict } = await rehearse({ interrupt: { mode: 'no-step-start', timeoutMs: 2000 } });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.cases.refusal.status, 'pass');
  assert.equal(verdict.cases.interrupt.status, 'fail');
  assert.ok(verdict.cases.interrupt.reasons.includes('session-unwitnessed'));
});

for (const [change, mutate] of [
  ['log append', ({ dataRoot }) => appendFile(path.join(dataRoot, 'opencode', 'log', 'opencode.log'), 'x', 'utf8')],
  ['seed history edit', ({ dataRoot, seedSessionId }) => changeMessageType(dataRoot, seedSessionId, 'private_handoff_edit')],
]) {
  test(`stops before allocating the interruption tree after a handoff ${change}`, async () => {
    const { verdict, roots } = await rehearse({
      betweenCases: (handoff) => {
        if (handoff.fromCase === 'refusal' && handoff.toCase === 'interrupt') return mutate(handoff);
      },
    });
    assert.equal(verdict.accepted, false);
    assert.equal(verdict.cases.refusal.status, 'pass');
    assert.deepEqual(verdict.cases.interrupt, { status: 'inconclusive', reasons: ['handoff-changed'] });
    assert.equal((await readdir(roots.caseTreesParent)).length, 3);
  });
}

test('skips interruption when refusal fails', async () => {
  const { verdict, roots } = await rehearse({
    refusal: { validOrder: true },
    betweenCases: ({ fromCase, toCase }) => assert.deepEqual([fromCase, toCase], ['success', 'refusal']),
  });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.cases.refusal.status, 'fail');
  assert.deepEqual(verdict.cases.interrupt, { status: 'inconclusive', reasons: ['earlier-case-not-passed'] });
  assert.equal((await readdir(roots.caseTreesParent)).length, 3);
});

test('fails interruption when the refusal message row changes', async () => {
  const changedValue = 'private_interrupt_edit';
  const { verdict } = await rehearse({
    beforeAfterSnapshot: ({ caseName, dataRoot }) => {
      if (caseName === 'interrupt') changeMessageType(dataRoot, refusalSessionId, changedValue);
    },
  });
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.cases.refusal.status, 'pass');
  assert.equal(verdict.cases.interrupt.status, 'fail');
  assert.ok(verdict.cases.interrupt.reasons.includes('row-changed'));
  assert.ok(!JSON.stringify(verdict).includes(changedValue));
});

for (const previousCase of ['seed', 'success', 'refusal']) {
  test(`rejects interruption that reuses the ${previousCase} session`, async () => {
    const { verdict } = await rehearse({
      interrupt: { sessionId: `ses_rehearsal_${previousCase}`, database: false },
    });
    assert.equal(verdict.accepted, false);
    assert.equal(verdict.cases.refusal.status, 'pass');
    assert.equal(verdict.cases.interrupt.status, 'fail');
    assert.deepEqual(verdict.cases.interrupt.reasons, [`${previousCase}-session-reused`]);
    assert.equal(verdict.cases.interrupt.counts.authorizedSessionRows, 0);
  });
}
