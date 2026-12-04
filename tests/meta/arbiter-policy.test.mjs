/** Verifies that every OW-114 trigger consumer follows the shared policy. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ARBITER_POLICIES, arbiterPolicy } from '../../src/home/lib/meta/arbiter-policy.mjs';
import { arbiterTaskRefusal, parseArbiterTask } from '../../src/home/lib/meta/arbiter-task.mjs';
import { ORDER_RULES, orderRuleMessage } from '../../src/home/lib/order-rules.mjs';
import { arbiterEvidence } from '../../src/home/lib/runner/arbiter-evidence.mjs';
import { arbiterPolicySection } from '../../src/home/lib/runner/prompts.mjs';
import { makeTempTree } from '../temp-tree.mjs';

function brief(trigger, extraSections = '', priorRuns = '## Prior runs\n- advisor-one\n') {
  return [
    '## Question\nWhich option?', '## Options\n- keep: Keep.\n- split: Split.', `## Trigger\n${trigger}`,
    '## Position\nkeep: Preserve the boundary.', priorRuns, '## Paths\n- src/entry.mjs', extraSections,
  ].join('\n\n');
}

test('OW-114 admits exactly three immutable trigger policies and refuses unknown values', () => {
  assert.deepEqual(ARBITER_POLICIES.map(({ trigger }) => trigger), ['disagreement', 'irreversible', 'operator-request']);
  assert.ok(Object.isFrozen(ARBITER_POLICIES));
  for (const entry of ARBITER_POLICIES) {
    assert.equal(arbiterPolicy(entry.trigger), entry);
    assert.ok(Object.isFrozen(entry));
    assert.ok(Object.isFrozen(entry.requiredSections));
  }
  for (const trigger of ['invented', 'toString', '', undefined]) {
    assert.equal(arbiterPolicy(trigger), undefined);
    assert.ok(arbiterTaskRefusal(brief(trigger)));
    assert.throws(() => arbiterEvidence({
      projectRunsRoot: '.', priorRuns: [], position: { option: 'keep' }, trigger,
    }), /valid trigger/);
  }
});

for (const policy of ARBITER_POLICIES) {
  const { trigger, requiresPriorRuns, requiresDifferentOption, requiredSections, stance } = policy;
  test(`${trigger} policy agrees with parser, evidence, rule texts and prompt`, () => {
    const extra = Object.keys(requiredSections).map((heading) => `## ${heading}\nCheck the retry boundary.`).join('\n\n');
    const parsed = parseArbiterTask(brief(trigger, extra));
    assert.equal(parsed.trigger, trigger);
    for (const [heading, field] of Object.entries(requiredSections)) {
      assert.equal(parsed[field], 'Check the retry boundary.');
      assert.ok(arbiterTaskRefusal(brief(trigger)).includes(heading));
      assert.ok(ORDER_RULES['arbiter-task-shape'].rule.includes(`## ${heading} only for ${trigger}`));
    }
    assert.equal(Boolean(arbiterTaskRefusal(brief(trigger, extra, ''))), requiresPriorRuns);

    const projectRunsRoot = makeTempTree('arbiter-policy-');
    const run = path.join(projectRunsRoot, parsed.priorRuns[0]);
    fs.mkdirSync(run);
    fs.writeFileSync(path.join(run, 'meta.json'), JSON.stringify({
      agent: 'codex-advisor', phase: 'advise', status: 'OK', finished_at: '2026-12-04T10:00:00Z',
    }), 'utf8');
    fs.writeFileSync(path.join(run, 'result.json'), JSON.stringify({
      recommendation: { option_id: 'keep', text: 'Keep the boundary.' }, rejected: [],
      strongest_counterargument: 'Retries may cross it.',
    }), 'utf8');
    assert.equal(arbiterEvidence({ projectRunsRoot, ...parsed, priorRuns: [] }).ok, !requiresPriorRuns);
    assert.equal(arbiterEvidence({ projectRunsRoot, ...parsed }).ok, !requiresDifferentOption);
    assert.equal(arbiterEvidence({ projectRunsRoot, ...parsed, position: { option: 'split' } }).ok, true);

    for (const key of ['arbiter-task-shape', 'arbiter-prior-run']) {
      const { rule } = ORDER_RULES[key];
      assert.ok(rule.includes(trigger));
      const requiredSentence = rule.split('. ').find((sentence) => sentence.includes('prior run is required'));
      assert.equal(requiredSentence.includes(trigger), requiresPriorRuns);
    }
    const differentSentence = ORDER_RULES['arbiter-prior-run'].rule.split('. ').at(-1);
    assert.equal(differentSentence.includes(trigger), requiresDifferentOption);
    for (const violation of ['empty-trigger', 'trigger-value', 'empty-prior-runs']) {
      const refusal = orderRuleMessage('arbiter-task-shape', { section: 'Trigger', violation, lineNo: 1, line: '' });
      assert.equal(refusal.includes(trigger), violation !== 'empty-prior-runs' || requiresPriorRuns);
    }
    assert.ok(arbiterPolicySection(policy, parsed.operatorDoubt).includes(stance));
  });
}
