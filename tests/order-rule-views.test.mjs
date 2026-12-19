/** Verifies that OW-143 compact views account for each catalogue rule and emit indexed text once. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { test } from 'node:test';
import { GUIDANCE_FRAGMENTS } from '../src/home/lib/guidance-fragments.mjs';
import { renderGuidance } from '../src/home/lib/guidance-render.mjs';
import { GUIDANCE_TOPICS as topics } from '../src/home/lib/guidance-topics.mjs';
import { ORDER_RULES } from '../src/home/lib/order-rules.mjs';
import { indexOrderRuleViews, ORDER_RULE_VIEWS } from '../src/home/lib/order-rule-views.mjs';

const readTopic = (topic) => fs.readFile(new URL(`../src/home/guidance/${topic}.md`, import.meta.url), 'utf8');

test('compact views index exactly the catalogue and justify every reference-only rule', () => {
  const index = indexOrderRuleViews(ORDER_RULES, ORDER_RULE_VIEWS);
  assert.deepEqual([...index.keys()].sort(), Object.keys(ORDER_RULES).sort());
  for (const [key, { start, next, reference }] of index) {
    assert.ok(start || next || reference, key);
    if (reference) assert.ok(reference.trim(), key);
  }
});

test('the index rejects omitted, unknown, duplicate and unplaced rules', () => {
  const [entry, ...rest] = ORDER_RULE_VIEWS;
  const [key] = entry;
  assert.throws(() => indexOrderRuleViews(ORDER_RULES, rest), new RegExp(`missing order rule in views: ${key}`));
  assert.throws(() => indexOrderRuleViews(ORDER_RULES, [...ORDER_RULE_VIEWS, entry]),
    new RegExp(`duplicate order rule in views: ${key}`));
  assert.throws(() => indexOrderRuleViews(ORDER_RULES, [['unknown-key', { next: 'fragment:retry' }]]),
    /unknown order rule in views: unknown-key/);
  for (const placement of [{}, { start: '' }, { reference: ' ' }, { reference: 'Reason', start: 'fragment:call' }]) {
    assert.throws(() => indexOrderRuleViews(ORDER_RULES, [[key, placement], ...rest]),
      new RegExp(`invalid view placement for order rule: ${key}`));
  }
});

test('indexed text is present once in each rendered compact topic', async () => {
  const index = indexOrderRuleViews(ORDER_RULES, ORDER_RULE_VIEWS);
  const full = await renderGuidance(await readTopic('order'), { topic: 'order', topics });
  const table = full.match(/^\| Agent \|[^\r\n]*(?:\r?\n\|[^\r\n]*)+/m)[0];
  for (const view of ['start', 'next']) {
    const topic = `order-${view}`;
    const rendered = await renderGuidance(await readTopic(topic), { topic, topics });
    for (const [key, placement] of index) {
      const source = placement[view];
      if (!source) continue;
      const prose = source === 'order-header-labels' ? table
        : source.startsWith('fragment:') ? GUIDANCE_FRAGMENTS[source.slice('fragment:'.length)]
        : ORDER_RULES[key].rule;
      assert.ok(prose?.trim(), `${key} has no text for ${topic}`);
      assert.equal(rendered.split(prose).length - 1, 1, `${key} in ${topic}`);
    }
  }
});

test('renderer catches a missing or duplicated fragment and a second rendering of a rule', async () => {
  const topic = 'order-start';
  const source = await readTopic(topic);
  const fragment = '{{fragment:scout}}';
  assert.ok(source.includes(fragment));
  for (const replacement of ['', `${fragment}\n${fragment}`]) {
    await assert.rejects(renderGuidance(source.replace(fragment, replacement), { topic, topics }),
      /order rule "scout-questions" must be emitted once/);
  }
  await assert.rejects(renderGuidance(`${source}\n{{order-rule:scout-questions}}`, { topic, topics }),
    /unindexed rule content "order-rule:scout-questions"/);
});
