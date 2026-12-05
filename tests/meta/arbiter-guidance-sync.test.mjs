/** Guards the handwritten trigger lists against policy drift under OW-114 D1. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { ARBITER_POLICIES } from '../../src/home/lib/meta/arbiter-policy.mjs';

const triggerValues = ARBITER_POLICIES.map(({ trigger }) => trigger).sort();
const files = [
  'src/home/guidance/arbiter.md',
  'src/claude/agents/codex-arbiter.md',
];

for (const file of files) {
  test(`${file} documents exactly the policy triggers and their evidence requirements`, () => {
    const source = fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
    const sections = source.split(/^### Trigger values\r?\n/m);
    assert.equal(sections.length, 2, 'Expected one Trigger values section');
    const list = sections[1].split(/^#{1,3} /m, 1)[0].trim();
    const entries = list.split(/\r?\n(?=\S)/).map((item) => {
      const entry = item.replace(/\s+/g, ' ').match(/^- `([^`]+)` (.+)$/);
      assert.ok(entry, `Expected a trigger bullet, got ${item}`);
      return entry.slice(1);
    });
    assert.deepEqual(entries.map(([trigger]) => trigger).sort(), triggerValues);

    if (source.startsWith('---')) {
      const description = source.match(/^description: .*? Поводы: ([^.]+)\./m);
      assert.ok(description, 'Expected the frontmatter description to list trigger values');
      const named = [...description[1].matchAll(/`([^`]+)`/g)].map(([, trigger]) => trigger);
      assert.deepEqual(named.sort(), triggerValues, 'Frontmatter trigger values');
    }

    for (const { trigger, requiresPriorRuns, requiresDifferentOption, requiredSections } of ARBITER_POLICIES) {
      const evidence = entries.find(([value]) => value === trigger)[1];
      assert.equal(evidence.includes('requires at least one completed `OK` `codex-advisor` `advise` run'),
        requiresPriorRuns, `${trigger} prior run requirement`);
      assert.equal(evidence.includes('No prior runs are needed.'), !requiresPriorRuns, `${trigger} optional prior runs`);
      assert.equal(evidence.includes('recommends a different option from `## Position`'),
        requiresDifferentOption, `${trigger} different option requirement`);
      assert.equal(evidence.includes('may agree with `## Position`'),
        requiresPriorRuns && !requiresDifferentOption, `${trigger} agreement allowed`);
      const headings = [...evidence.matchAll(/non-empty `## ([^`]+)` section/g)].map(([, heading]) => heading);
      assert.deepEqual(headings.sort(), Object.keys(requiredSections).sort(), `${trigger} required sections`);
    }
  });
}
