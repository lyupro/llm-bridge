/** OW-120 / Plan_85 D41 ties the review prompt to the judge's Git evidence requirement. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ANSWER_RULES, answerRuleMessage, answerRuleStatements, validateAnswerRules } from '../src/home/lib/answer-rules.mjs';
import { RULES } from '../src/home/lib/answer-rules/review.mjs';
import { reviewGitReadCommands } from '../src/home/lib/runner/git-read-prompt.mjs';
import { INSTRUCTIONS } from '../src/home/lib/runner/prompts.mjs';

const AGENT = 'codex-review';
const KEY = 'git-evidence-unavailable';

test('registers the unconditional default-phase review answer rule', () => {
  assert.equal(ANSWER_RULES[AGENT], RULES);
  assert.doesNotThrow(() => validateAnswerRules({ [AGENT]: RULES }));
  assert.deepEqual(Object.keys(RULES), [KEY]);
  assert.deepEqual(RULES[KEY].phases, ['default']);
  assert.equal(RULES[KEY].when, 'always');
  assert.deepEqual(RULES[KEY].data, ['cause']);
  assert.deepEqual(answerRuleStatements(AGENT, 'default'), [RULES[KEY].rule]);
  assert.deepEqual(answerRuleStatements(AGENT, 'advise'), []);
});

test('the review catalog reproduces the existing proof failure reasons', () => {
  for (const [cause, reason] of [
    ['no runner evidence', 'git-evidence-unavailable: no runner evidence'],
    ['capture lost (event-log-budget). Unproven diff-head',
      'git-evidence-unavailable: capture lost (event-log-budget). Unproven diff-head'],
    ['unproven status, diff-head, diff-base, show, op-five +2',
      'git-evidence-unavailable: unproven status, diff-head, diff-base, show, op-five +2'],
    ['delivery unverified for status, diff-head', 'git-evidence-unavailable: delivery unverified for status, diff-head'],
  ]) assert.equal(answerRuleMessage(AGENT, KEY, { cause }), reason);
  assert.throws(() => answerRuleMessage(AGENT, KEY), /invalid answer rule values/);
});

test('the review prompt states the complete frozen grant evidence requirement', () => {
  const prompt = INSTRUCTIONS[AGENT]({}, {
    label: 'uncommitted changes', files: [], diffCommand: reviewGitReadCommands({ kind: 'uncommitted' }),
  });
  const heading = 'Rules checked after the run (a filled answer that breaks any one is rejected whole):';
  const rule = 'Base review evidence on successful `git-read` calls without `--paths` for every operation required by the frozen grant '
    + '(`status` and `diff-head` for uncommitted changes, `diff-base` for a base comparison, and `show` of the pinned commit for a commit review).';
  assert.ok(prompt.includes(`\n${heading}\n- ${rule}\n`));
});
