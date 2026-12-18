/** Guards Plan_80 E29: a decision reference must identify one entry across a whole plan. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withTempTree } from './temp-tree.mjs';
import { checkDecisionIds } from '../scripts/open-work/decision-ids.mjs';
import { validateOpenWork } from '../scripts/open-work/check.mjs';

const heading = '## Decisions';
const plan = 'docs/plans/Plan_80.md';

async function fixture(files, work) {
  return withTempTree('open-work-decision-ids-', async (directory) => {
    for (const [relative, contents] of Object.entries(files)) {
      const file = path.join(directory, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, contents, 'utf8');
    }
    return work(directory);
  });
}

test('unique decision IDs, including prefixes and lowercase suffixes, pass', async () => {
  await fixture({ [plan]: `${heading}\n${['E25', 'E24a', 'D4', 'RT-D19', 'A19', 'ABC-XYZ123z']
    .map((id) => `- **${id} — Decision.**`).join('\n')}\n` }, (directory) => {
    assert.deepEqual(checkDecisionIds(directory), []);
  });
});

test('repeated E25 across sections reports both line numbers in both validation modes', async () => {
  const text = `# Plan\r\n\r\n${heading}\r\n- **E25 — a\r\n## Later decisions\r\n- **E25 — b\r\n`;
  await fixture({ [plan]: text }, (directory) => {
    const violation = `${plan}:4: decision id E25 repeats at lines 4, 6`;
    assert.deepEqual(checkDecisionIds(directory), [violation]);
    for (const strict of [false, true]) {
      const result = validateOpenWork(directory, { strict });
      assert.ok(result.violations.includes(violation));
      assert.ok(!result.notices.includes(violation));
    }
  });
});

test('entries before headings and below level-three headings count across the whole plan', async () => {
  await fixture({ [plan]: `# Plan\n- **E25 — Before.**\n${heading} (ledger)\n`
    + '### Group\n- **E25 — Decision.**\n## Other\n- **E25 — Journal.**\n' }, (directory) => {
    assert.deepEqual(checkDecisionIds(directory), [`${plan}:2: decision id E25 repeats at lines 2, 5, 7`]);
  });
  await fixture({ [plan]: `${heading}\n- **E25 — First.**\n### Group\n- **E25 — Second.**\n` }, (directory) => {
    assert.deepEqual(checkDecisionIds(directory), [`${plan}:2: decision id E25 repeats at lines 2, 4`]);
  });
});

test('dated journal entries do not collide with a decision', async () => {
  await fixture({ [plan]: `${heading}\n- **R1 (2026-10-20) — Journal.**\n`
    + '- **R1 (2026-10-20 ~15:08) — Journal.**\n- **R1 — Decision.**\n' }, (directory) => {
    assert.deepEqual(checkDecisionIds(directory), []);
  });
});

test('plans without a decision ledger still detect duplicate decisions', async () => {
  await fixture({ [plan]: '# Plan\n## Other\n- **E25 — First.**\n- **E25 — Second.**\n' }, (directory) => {
    assert.deepEqual(checkDecisionIds(directory), [`${plan}:3: decision id E25 repeats at lines 3, 4`]);
  });
});

test('missing plans folder passes the decision check and normal fresh-clone validation', async () => {
  await fixture({}, (directory) => {
    assert.deepEqual(checkDecisionIds(directory), []);
    assert.deepEqual(validateOpenWork(directory).violations, []);
  });
});

for (const [id, entry] of [
  ['D4', '- **D4 — text'],
  ['D4', '- **D4. Title.**'],
  ['RT-D19', '- **RT-D19 — text'],
  ['E24a', '- **E24a — text'],
]) {
  test(`recognizes repeated decisions in the format ${entry}`, async () => {
    await fixture({ [plan]: `${heading}\n${entry}\n${entry}\n` }, (directory) => {
      assert.deepEqual(checkDecisionIds(directory), [`${plan}:2: decision id ${id} repeats at lines 2, 3`]);
    });
  });
}

for (const [entry, decision] of [
  ['- **D4.** check', '- **D4. Title.**'],
  ['- **B10** — step', '- **B10 — decision'],
  ['- **R1 (2026-10-20) — journal', '- **R1 — decision'],
  ['- **D4. — text', '- **D4. Title.**'],
]) {
  test(`excludes non-decision entry ${entry}`, async () => {
    await fixture({ [plan]: `${heading}\n${entry}\n${decision}\n` }, (directory) => {
      assert.deepEqual(checkDecisionIds(directory), []);
    });
  });
}

test('reports one violation per repeated ID with all locations', async () => {
  await fixture({ [plan]: `${heading}\n- **E25 — First\n- **D4. Text.**\n`
    + '- **E25 — Second\n- **D4. Another title.**\n- **E25. Third title.**\n' }, (directory) => {
    assert.deepEqual(checkDecisionIds(directory), [
      `${plan}:2: decision id E25 repeats at lines 2, 4, 6`,
      `${plan}:3: decision id D4 repeats at lines 3, 5`,
    ]);
  });
});

test('top-level plan files are independent and unrelated entries are ignored', async () => {
  const unique = `${heading}\n- **E25 — Decision.**\n`;
  const duplicate = `${unique}- **E25 — Duplicate.**\n`;
  await fixture({
    [plan]: unique,
    'docs/plans/Plan_81.md': unique,
    'docs/plans/nested/Plan_82.md': duplicate,
    'docs/plans/Other.md': duplicate,
    'docs/plans/Plan_83.txt': duplicate,
  }, (directory) => {
    assert.deepEqual(checkDecisionIds(directory), []);
  });
});

test('IDs outside the fixed grammar and lines without the decision prefix are ignored', async () => {
  const entries = ['E25aa', 'ABCD1', 'A-BCDE1', 'e25', 'A-B-C1', 'E25x1'];
  const lines = entries.flatMap((id) => [`- **${id} — Text`, `- **${id} — Text`]);
  lines.push('  - **E25 — Indented', '* **E25 — Other bullet', '- E25 — Plain', '- **E25 (journal)');
  await fixture({ [plan]: `${heading}\n${lines.join('\n')}\n- **E25 — Decision\n` }, (directory) => {
    assert.deepEqual(checkDecisionIds(directory), []);
  });
});

const folder = 'docs/plans/Plan_85-x';
const decision = '- **D5 — Decision.**\n';

test('reports a repeated ID across two item files in path order and through validateOpenWork', async () => {
  const first = `${folder}/01-a.md`;
  const second = `${folder}/02-b.md`;
  await fixture({
    [second]: '\n'.repeat(8) + decision,
    [first]: '\n'.repeat(3) + decision,
  }, (directory) => {
    const violation = `${first}:4: decision id D5 repeats at ${first}:4, ${second}:9`;
    assert.deepEqual(checkDecisionIds(directory), [violation]);
    for (const strict of [false, true]) {
      const result = validateOpenWork(directory, { strict });
      assert.ok(result.violations.includes(violation));
      assert.ok(!result.notices.includes(violation));
    }
  });
});

test('reports a repeated ID across an item file, its history file, and deeper history', async () => {
  const item = `${folder}/01-a.md`;
  const history = `${folder}/history/01-a.md`;
  const deeper = `${folder}/history/01/archive.md`;
  await fixture({ [deeper]: decision, [history]: decision, [item]: decision }, (directory) => {
    assert.deepEqual(checkDecisionIds(directory), [
      `${item}:1: decision id D5 repeats at ${item}:1, ${history}:1, ${deeper}:1`,
    ]);
  });
});

test('treats a migrating plan as one plan and reports its legacy file first', async () => {
  const legacy = `${folder}.md`;
  const item = `${folder}/01-a.md`;
  const readme = `${folder}/README.md`;
  await fixture({ [item]: decision, [legacy]: '\n' + decision, [readme]: decision }, (directory) => {
    assert.deepEqual(checkDecisionIds(directory), [
      `${legacy}:2: decision id D5 repeats at ${legacy}:2, ${item}:1, ${readme}:1`,
    ]);
  });
});

test('allows the same ID in two different plan folders', async () => {
  await fixture({
    [`${folder}/01-a.md`]: decision,
    'docs/plans/Plan_86-y/01-a.md': decision,
  }, (directory) => {
    assert.deepEqual(checkDecisionIds(directory), []);
  });
});

test('reports full locations for repeats within one folder file and orders plans by code unit', async () => {
  const first = 'docs/plans/Plan_85-Z/01-a.md';
  const second = `${folder}/01-a.md`;
  const duplicate = decision + '\n' + decision;
  await fixture({ [second]: duplicate, [first]: duplicate }, (directory) => {
    assert.deepEqual(checkDecisionIds(directory), [
      `${first}:1: decision id D5 repeats at ${first}:1, ${first}:3`,
      `${second}:1: decision id D5 repeats at ${second}:1, ${second}:3`,
    ]);
  });
});

test('ignores non-Markdown files and folders outside the Plan_ naming rule', async () => {
  await fixture({
    [`${folder}/01-a.md`]: decision,
    [`${folder}/history/01-a.txt`]: decision,
    'docs/plans/Other/history/01-a.md': decision.repeat(2),
  }, (directory) => {
    assert.deepEqual(checkDecisionIds(directory), []);
  });
});

test('does not follow linked plan folders or linked subfolders', async () => {
  await fixture({
    [`${folder}/01-a.md`]: decision,
    'outside/01-a.md': decision.repeat(2),
  }, (directory) => {
    const target = path.join(directory, 'outside');
    fs.symlinkSync(target, path.join(directory, 'docs/plans/Plan_86-link'), 'junction');
    fs.symlinkSync(target, path.join(directory, folder, 'history'), 'junction');
    assert.deepEqual(checkDecisionIds(directory), []);
  });
});
