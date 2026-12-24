/**
 * Guards the on-demand package texts routed by the rules core (Plan_64 B7b, D5, D9, D10).
 *
 * An advertised topic without an installed source breaks the task-file contract at delegation.
 * Plan_79 D3 removes the unexplained topic cap; D10 requires receipt-based lookup
 * because a literal run-store root becomes false when records move. Command references must stay
 * in the registry so the package never ships guidance that sends a caller to a missing command.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { COMMANDS } from '../cli/command-registry.mjs';
import { GUIDANCE_TOPICS } from '../src/home/lib/guidance-topics.mjs';
import { ORDER_RULES } from '../src/home/lib/order-rules.mjs';
import { SHELL_UNSAFE_SEQUENCES } from '../src/home/lib/shell-unsafe.mjs';
import { SCHEMAS } from '../src/home/lib/runner/schemas.mjs';
import { makeHomeImage } from './home-image.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const guidanceDir = path.join(root, 'src', 'home', 'guidance');
const topics = Object.keys(GUIDANCE_TOPICS);
const registered = new Set(COMMANDS.map((command) => command.name));
const readTopic = (topic) => fs.readFileSync(path.join(guidanceDir, `${topic}.md`), 'utf8');

async function installedHome(t) {
  const home = await makeHomeImage(t);
  const { renderGuidance } = await import(pathToFileURL(path.join(home, 'lib', 'guidance-render.mjs')).href);
  return { home, renderGuidance };
}

const codeList = (values) => values.map((value) =>
  value.includes('`') ? '`` ' + value + ' ``' : '`' + value + '`').join(', ');

test('the guidance folder contains exactly the registered topic files', () => {
  const entries = fs.readdirSync(guidanceDir, { withFileTypes: true });
  assert.deepEqual(entries.map((entry) => entry.name).sort(), topics.map((topic) => `${topic}.md`).sort());
  for (const entry of entries) assert.ok(entry.isFile(), `${entry.name} must be a file`);
});

for (const topic of topics) {
  test(`${topic} starts with its topic heading`, () => {
    assert.match(readTopic(topic), new RegExp(`^# ${topic}\\r?\\n`));
  });

  test(`${topic} renders from an installed home without placeholders`, async (t) => {
    const { home, renderGuidance } = await installedHome(t);
    const text = fs.readFileSync(path.join(home, 'guidance', `${topic}.md`), 'utf8');
    assert.doesNotMatch(await renderGuidance(text, {
      topic, configPath: path.join(home, 'config.json'), topics: GUIDANCE_TOPICS,
    }), /{{/);
  });

  test(`${topic} never names a run-store root`, () => {
    assert.doesNotMatch(readTopic(topic), /codex-runs|\.lyupro|\.llm-bridge[\\/]|runs[\\/]/);
  });

  test(`${topic} names only registered commands`, () => {
    for (const match of readTopic(topic).matchAll(/`llm-bridge\s+(\w+)/g)) {
      assert.ok(registered.has(match[1]), `${topic}.md names unregistered command: ${match[1]}`);
    }
  });
}

// OW-126 D1 puts bridge procedure in the package while the host owns routing and decision checks.
test('workflow guidance assigns roles, bridge routes and independent acceptance', () => {
  const text = readTopic('workflow').replace(/\s+/g, ' ');
  for (const required of [
    'Use the assignment to determine the role, regardless of model.',
    'session that received the task from the operator is the orchestrator',
    'whether a bridge agent or subagent, does its own work and never re-delegates',
    'scout for reading and diagnosis, build for writing, review for a second opinion on a diff',
    'advisor before a design choice, and arbiter for one disputed or irreversible fork',
    'As orchestrator, do only trivial edits, acceptance and commits yourself',
    'Review and accept the work in a separate pass. Never ask an executor to accept its own work.',
  ]) assert.ok(text.includes(required), required);
});

test('workflow and concurrency guidance agree on the limits for first useful orders', () => {
  const section = /^## First useful order\r?\n([\s\S]*?)(?=^## )/m.exec(readTopic('workflow'));
  assert.ok(section, 'First useful order section is missing');
  const text = section[1].replace(/\s+/g, ' ');
  for (const required of [
    'Never invent work, duplicate an assignment or investigate the same question yourself.',
    'Operator decisions, step approvals and required advice come first wherever the host prescribes them.',
    'Send only work the host already permits.',
    'Keep one writer per working tree and at most five readers across sessions, fewer if the host, quota or machine requires it.',
  ]) assert.ok(text.includes(required), required);

  const concurrency = readTopic('concurrency');
  assert.match(concurrency, /at most five readers at once across sessions/);
  assert.doesNotMatch(concurrency, /\bfreely\b/i);
});

test('workflow guidance follows runner recovery before host fallback', () => {
  const text = readTopic('workflow').replace(/\s+/g, ' ');
  assert.match(text, /On `LIMIT` or `UNAVAILABLE`, check `git status` first after a writing run\. Keep the verdict and any partial work\. Follow the runner's single `Action:` row, then hand the planned steps to the next bridge the host allows or to the host's fallback executor\./);
  for (const required of [
    "separate fallback executor on the orchestrator's current model with the needed permissions and file boundary",
    'If no route is available, tell the operator what blocks progress',
    'Name every skipped bridge in the final summary',
    'The host owns its general policy, bridge order and fallback binding',
  ]) assert.ok(text.includes(required), required);
});

test('workflow guidance records advice and names who checks it', () => {
  const source = readTopic('workflow');
  const text = source.replace(/\s+/g, ' ');
  for (const required of [
    "Before a writing order that lets the executor choose the implementation approach. Name the advise run or a reason label in the order's `advice:` line.",
    'Before asking the operator to choose a method or design the orchestrator recommends.',
    "After the operator rejects the orchestrator's recommendation.",
    'Record one `advice:` line for each new decision in the owning plan.',
    'The runner checks the task-file header, including `advice:` on build orders.',
    'The host alone checks polls, advice timing before a poll, and the `advice:` line in the plan.',
  ]) assert.ok(text.includes(required), required);
  for (const topic of ['order', 'advisor', 'arbiter']) {
    assert.ok(text.includes(`\`llm-bridge guidance ${topic}\``), topic);
  }
  assert.ok(source.length < readTopic('order').length / 2, 'workflow should stay brief');
});

test('workflow guidance routes the first order, context refresh and repeats', () => {
  const text = readTopic('workflow').replace(/\s+/g, ' ');
  for (const required of [
    'Before the first task file, read `llm-bridge guidance order-start` and follow it.',
    'Reuse it while it is in context.',
    'Reread it after compaction or a package update.',
    'Derive the file boundary anew for each assignment.',
    'Read `llm-bridge guidance order-next` before any repeat.',
    'Never copy order rules into your own rules files.',
    'If guidance fails, stop and show its output to the operator.',
  ]) assert.ok(text.includes(required), required);
});

test('budget guidance reflects the edited config in the installed home', async (t) => {
  const { home, renderGuidance } = await installedHome(t);
  const configPath = path.join(home, 'config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const { AGENTS } = await import(pathToFileURL(path.join(home, 'lib', 'agents.mjs')).href);
  const [agent, { budget }] = Object.entries(AGENTS).find(([, { role }]) => role === 'advisor');
  const advise = budget.advise + 1;
  config.budgets = { ...config.budgets, advisor: { ...config.budgets?.advisor, advise } };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');

  const source = fs.readFileSync(path.join(home, 'guidance', 'budget.md'), 'utf8');
  const text = await renderGuidance(source, { topic: 'budget', configPath, topics: GUIDANCE_TOPICS });
  const lines = text.split('\n');
  assert.ok(lines.includes(`| ${agent} | advise | ${advise} | host config |`));
  assert.ok(lines.includes(`| ${agent} | scope | ${budget.scope} | package |`));
  assert.ok(lines.includes(`Budgets the runner enforces on this host. \`host config\` values come from ${configPath}.`));
});

test('order renders the shell list in the source array order', async (t) => {
  const { renderGuidance } = await installedHome(t);
  const text = await renderGuidance(readTopic('order'),
    { topic: 'order', topics: GUIDANCE_TOPICS });
  assert.equal(/Forbidden shell sequences are (.*?)\./.exec(text)?.[1], codeList(SHELL_UNSAFE_SEQUENCES));
});

test('order guidance explains both web citation forms and the host-binding fallback', () => {
  const section = readTopic('order').split('## Scout question kinds\n')[1].split('\n## ')[0];
  assert.match(section, /bare absolute HTTP\(S\) URL or one complete inline Markdown link\s+with a bare absolute HTTP\(S\) target/);
  assert.match(section, /The target hostname must match a hostname returned by a completed search/);
  assert.match(section, /If completed searches expose no URLs,\s+either form .* suffices \(`binding: unavailable`\)/);
});

test('order guidance renders the installed header schema, advisor ledger and build boundary', async (t) => {
  const { home, renderGuidance } = await installedHome(t);
  const { ORDER_AGENTS, orderLabelsFor } = await import(pathToFileURL(path.join(home, 'lib', 'order-schema.mjs')).href);
  const source = fs.readFileSync(path.join(home, 'guidance', 'order.md'), 'utf8');
  const text = await renderGuidance(source, { topic: 'order', topics: GUIDANCE_TOPICS });
  const lines = text.split(/\r?\n/);
  const header = lines.indexOf('| Agent | Required labels | Conditional labels | Optional labels |');
  assert.ok(header >= 0, 'header-label table is missing');
  assert.equal(lines[header + 1], '| --- | --- | --- | --- |');

  // On 2026-11-20 the handwritten table missed codex-arbiter after the fifth dispatcher was registered.
  const rows = [];
  for (let index = header + 2; lines[index]?.trimStart().startsWith('|'); index++) {
    const cells = lines[index].split('|').map((cell) => cell.trim());
    assert.equal(cells.length, 6, lines[index]);
    assert.equal(cells[0], '');
    assert.equal(cells[5], '');
    const [agent, ...columns] = cells.slice(1, -1);
    const labels = columns.map((column) => column === '—' ? [] : column.split(', ').map((label) => {
      assert.match(label, /^`[^`]+`$/);
      return label.slice(1, -1);
    }));
    rows.push([agent, labels]);
  }
  const agents = rows.map(([agent]) => agent);
  assert.ok(agents.includes('codex-arbiter'));
  assert.deepEqual(agents, ORDER_AGENTS);
  for (const [agent, columns] of rows) {
    const schema = orderLabelsFor(agent);
    assert.deepEqual(columns, [
      schema.filter(({ required }) => required).map(({ label }) => label),
      schema.filter(({ conditional }) => conditional).map(({ label }) => label),
      schema.filter(({ optional }) => optional).map(({ label }) => label),
    ], agent);
  }
  assert.deepEqual(rows.filter(([, columns]) => columns.flat().includes('decisions')).map(([agent]) => agent),
    ['codex-advisor']);
  assert.match(lines[header + 3 + rows.length], /exactly one `advice:` line \(see \[Advice\]\(#advice\)\)/);
  assert.ok(text.includes('`decisions` names one repository-relative decision-ledger file of the owning plan '
    + 'so the advise answer reports whether the question is already decided there; declare it in each phase '
    + 'that should check the ledger, as phases do not inherit it. Omit it when there is no ledger.'));

  // OW-111 D1: the installed topic owns file selection even when the parent conversation continues.
  const boundary = /^## File boundary\n\n([\s\S]*?)(?=\n## )/m.exec(text)?.[1];
  assert.ok(boundary, 'File boundary section is missing');
  const ownership = boundary.split('\n\n', 1)[0].replace(/\s+/g, ' ');
  for (const phrase of [
    'For an assigned build, the orchestrator selects the smallest complete set of paths',
    'within the current authorization', 'existing files in `scope` and new files in `scope new`',
    'continuing the parent conversation or preparing another order',
    'reread this topic', 'derive the boundary from the current assignment',
    'Routine file selection needs no operator vote',
    'only about an unresolved product or behaviour decision and its consequences',
    'Explicit operator prohibitions on paths', 'terms of a data-transfer consent', 'host sandbox decisions still apply',
    'read-only advisor or scout grant does not authorize a build',
    'completed read-only pass does not require a vote on files for a separately authorized build',
    "Continuing the parent conversation does not grant the runner's `resume:`",
  ]) assert.ok(ownership.includes(phrase), phrase);

  const example = /^```text\n([\s\S]*?)\n```$/m.exec(boundary)?.[1];
  assert.ok(example, 'build header example is missing');
  const paths = [...example.matchAll(/^(scope(?: new)?): ([^,\s]+)$/gm)];
  assert.deepEqual(paths.map(([, label]) => label), ['scope', 'scope new']);
  assert.notEqual(paths[0][2], paths[1][2]);
  assert.match(example, /^advice: \/example\/[^\s]+$/m);
});

test('advisor guidance explains ledger states and the operator decision boundary', () => {
  const text = readTopic('advisor');
  for (const required of ['## Decision ledger', 'decisions: <repository-relative ledger file>',
    'Phases do not inherit this label.', 'Already decided:', 'found <address>',
    'not-found (not found in the ledger)', 'not-checked (no ledger supplied)',
    'legacy result; field absent', 'unreadable schema; field not checked',
    'read the recorded decision before asking the operator', 'do not ask again what it already decides',
    'conflicts with it explains the conflict', 'supplied ledger has no entry',
    'no assurance that the question is undecided', 'ledger-replaced', 'retry:', 'ledger-changed',
    'a repeat with another ledger needs a new order id']) assert.ok(text.includes(required), required);
});

test('advisor guidance explains the empty-resume limit and resubmitting the original retry order', () => {
  const text = readTopic('advisor');
  for (const required of ['two consecutive resume passes', '`pass_output.state: absent`',
    'only `retry:` remains', '`unknown` never counts', 'model output resets the count',
    'original order file again with the ready retry line', 'same question, options, paths and `decisions:`',
    '`task-original.md`', "new order file's body and current settings"]) {
    assert.ok(text.includes(required), required);
  }
});

test('records renders both required review field arrays from the schema', async (t) => {
  const { renderGuidance } = await installedHome(t);
  const text = await renderGuidance(readTopic('records'),
    { topic: 'records', topics: GUIDANCE_TOPICS });
  const review = SCHEMAS['codex-review'];
  const match = /Top-level fields: (.*?); finding fields: (.*?)\./.exec(text);
  assert.ok(match);
  assert.equal(match[1], codeList(review.required));
  assert.equal(match[2], codeList(review.properties.findings.items.required));
});
test('order renders every registered rule key exactly once before free refusals', async (t) => {
  const { renderGuidance } = await installedHome(t);
  const source = readTopic('order');
  assert.match(source, /## Rules the runner enforces\n\nThese are the rules a pre-start refusal names\.\n\n{{order-rules:all}}/);
  assert.ok(source.indexOf('## Rules the runner enforces') < source.indexOf('## Free refusals'));
  const text = await renderGuidance(source, { topic: 'order', topics: GUIDANCE_TOPICS });
  const keys = [...text.matchAll(/^- `([^`]+)`: /gm)].map((match) => match[1]);
  assert.deepEqual(keys.sort(), Object.keys(ORDER_RULES).sort());
  for (const key of Object.keys(ORDER_RULES)) {
    assert.equal(text.split(`\`${key}\``).length - 1, 1, `${key} must appear once`);
    assert.ok(text.includes(`- \`${key}\`: ${ORDER_RULES[key].rule}`));
  }
});

test('every rule-owning topic reads its rules from the registry', () => {
  for (const topic of new Set(Object.values(ORDER_RULES).map((rule) => rule.topic))) {
    assert.ok(Object.hasOwn(GUIDANCE_TOPICS, topic), `unknown rule topic: ${topic}`);
    if (topic !== 'order') {
      assert.ok(readTopic(topic).includes(`{{order-rules:${topic}}}`), `${topic} must render its registered rules`);
    }
  }
});

test('no topic keeps a verbatim handwritten copy of a registered rule', () => {
  for (const topic of topics) {
    const text = readTopic(topic);
    for (const [key, rule] of Object.entries(ORDER_RULES)) {
      assert.ok(!text.includes(rule.rule), `${topic} must not hand-copy ${key}`);
    }
  }
});

test('verify guidance leaves line-count and section-boundary rules in the registry', () => {
  const text = readTopic('order');
  assert.ok(text.includes('The dispatcher never reads that file and never puts the command on the command line.'));
  assert.doesNotMatch(text, /heading, one line/);
  const rule = ORDER_RULES['verify-line'].rule;
  assert.match(rule, /exactly one non-empty command line/);
  assert.match(rule, /blank lines are ignored/);
  assert.match(rule, /next heading of the same or a higher level/);
  assert.match(rule, /paragraph or a second command, counts as another line/);
  assert.match(rule, /Put ## Verify last or follow it with another heading/);
});
