/** Guards OW-114 D1 after a fresh arbitration was refused as a repeat of an advisor run. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chainBaseline, chainRuns, taskFingerprint } from '../../src/home/lib/meta/chain.mjs';
import { ORDER_AGENTS, passIdentityFor } from '../../src/home/lib/order-schema.mjs';
import { passDecision } from '../../src/home/lib/runner/pass-gate.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { makeChainRoot, CHAIN_REPO, CHAIN_SLUG } from './test-fixtures.mjs';

const taskChainAgents = ['codex-scout', 'codex-build', 'codex-review', 'codex-advisor'];
const arbiter = 'codex-arbiter';
const advisor = 'codex-advisor';
const hash = taskFingerprint('Which boundary should own this decision?');

test('every registry agent declares a valid pass identity policy', () => {
  const expected = Object.fromEntries(taskChainAgents.map((agent) => [agent, 'task-chain']));
  expected[arbiter] = 'order-id';
  assert.deepEqual(Object.fromEntries(ORDER_AGENTS.map((agent) => [agent, passIdentityFor(agent)])), expected);
  for (const agent of [undefined, 'codex-unknown', 'constructor']) {
    assert.throws(() => passIdentityFor(agent), /pass identity policy/);
  }
});

test('advisor and arbiter orders with the same slug and task text have independent chains', () => {
  const advice = { name: 'advisor', agent: advisor, taskHash: hash, orderId: 'Advice-1' };
  const root = makeChainRoot([advice]);
  assert.deepEqual(chainRuns(root, CHAIN_REPO, arbiter, CHAIN_SLUG, hash, 'Arbitrate-1'), []);

  const arbitration = { name: 'arbiter', agent: arbiter, taskHash: hash, orderId: 'Arbitrate-1' };
  const both = makeChainRoot([advice, arbitration]);
  assert.deepEqual(chainRuns(both, CHAIN_REPO, advisor, CHAIN_SLUG, hash, 'Advice-1'), ['advisor']);
  assert.deepEqual(chainRuns(both, CHAIN_REPO, arbiter, CHAIN_SLUG, hash, 'Arbitrate-2'), []);
});

test('the pass gate admits a fresh arbitration with an advisor run for the same brief', async (t) => {
  const taskText = `## Question
Which boundary should own the decision?

## Options
- keep: Keep the boundary.
- split: Split the boundary.

## Trigger
irreversible

## Position
split: Each caller needs its own decision.

## Paths
- src/entry.mjs
`;
  const repoRoot = makeTempTree('ow114-repo-');
  const projectRunsRoot = makeChainRoot([{
    name: 'advisor',
    repo: repoRoot,
    agent: advisor,
    taskHash: taskFingerprint(taskText),
    orderId: 'Advice-1',
    meta: { status: 'OK' },
  }]);
  const attachAt = t.mock.fn(() => null);
  const decision = await passDecision({
    opts: { agent: arbiter, slug: CHAIN_SLUG, orderId: 'Arbitrate-1', continue: false },
    taskText, header: {}, projectRunsRoot, repoRoot,
    attachAt, runEnv: { models: {} },
  });
  assert.equal(decision.refusal, undefined);
  assert.deepEqual(decision.chain, []);
  assert.equal(attachAt.mock.callCount(), 1);
  assert.equal(attachAt.mock.calls[0].arguments[0].agent, arbiter);
  assert.equal(decision.arbiterInput.input.task.trigger, 'irreversible');
});

test('arbitration uses only the same repository, agent and exact order id', () => {
  const orderId = 'Arbitrate-1';
  const arbiterRun = { name: 'arbiter', agent: arbiter, taskHash: hash, orderId, before: 'arbiter baseline' };
  const root = makeChainRoot([
    arbiterRun,
    { ...arbiterRun, name: 'advisor', agent: advisor, before: 'advisor baseline' },
    { ...arbiterRun, name: 'other-repo', repo: '/repo/elsewhere' },
    { ...arbiterRun, name: 'legacy', agent: null },
    { ...arbiterRun, name: 'other-id', orderId: 'Arbitrate-2' },
    { ...arbiterRun, name: 'no-id', orderId: undefined },
  ]);
  assert.deepEqual(chainRuns(root, CHAIN_REPO, arbiter, 'renamed', 'reworded', orderId, 'advisor'), ['arbiter']);
  assert.equal(chainBaseline(root, CHAIN_REPO, arbiter, 'renamed', 'reworded', orderId), 'arbiter baseline');
  assert.deepEqual(chainRuns(root, CHAIN_REPO, arbiter, CHAIN_SLUG, hash, 'arbitrate-1', 'advisor'), []);
  assert.deepEqual(chainRuns(root, CHAIN_REPO, arbiter, CHAIN_SLUG, hash, ' Arbitrate-1 '), []);
  assert.deepEqual(chainRuns(root, CHAIN_REPO, arbiter, CHAIN_SLUG, hash, '', 'arbiter'), []);
  assert.deepEqual(chainRuns(root, CHAIN_REPO, arbiter, CHAIN_SLUG, hash, 'Arbitrate-3', 'arbiter'), []);
});

for (const agent of taskChainAgents) {
  test(`${agent} retains task-chain handles and ignores arbitration grants and runs`, () => {
    const root = makeChainRoot([
      { name: 'by-slug', slug: ' SAME-SLUG ', taskHash: 'unrelated', orderId: 'slug-order' },
      { name: 'by-hash', slug: 'different-slug', taskHash: ' SAME-HASH ', orderId: 'hash-order' },
      { name: 'by-order', slug: 'another-slug', taskHash: 'unrelated', orderId: ' Order-1 ' },
      { name: 'legacy', agent: null, slug: 'same-slug' },
      { name: 'grant-source', agent: advisor, slug: 'prior-slug', taskHash: 'prior-hash', orderId: 'prior-order' },
      { name: 'grant-linked', slug: 'different-slug', orderId: 'prior-order' },
      { name: 'arbiter-match', agent: arbiter, slug: 'same-slug', taskHash: 'same-hash', orderId: 'Order-1' },
      { name: 'arbiter-grant', agent: arbiter, slug: 'other-grant-slug', orderId: 'other-grant-order' },
      { name: 'unrelated', slug: 'other-grant-slug', orderId: 'other-grant-order' },
    ]);
    assert.deepEqual(chainRuns(root, CHAIN_REPO, agent, 'same-slug', 'same-hash', 'Order-1', 'grant-source'), [
      'by-hash', 'by-order', 'by-slug', 'grant-linked', 'grant-source', 'legacy',
    ]);
    assert.deepEqual(chainRuns(root, CHAIN_REPO, agent, '', '', '', 'arbiter-grant'), []);
  });
}
