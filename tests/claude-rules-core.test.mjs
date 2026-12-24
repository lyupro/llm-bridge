/**
 * Guards the always-loaded rules core installed into `<host>/rules/llm-bridge/` (Plan_64 D5, D10).
 *
 * The core is paid for in every session of every project: the inventory measured the full package
 * text at ~1 600 tokens, so D5 keeps only a routing core under a 600-token ceiling. A `paths`
 * frontmatter would turn it into a conditional rule that never loads before the first delegation,
 * and a literal run root would be false before and after the run-records move (D10).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENTS } from '../src/home/lib/agents.mjs';
import { COMMANDS } from '../cli/command-registry.mjs';
import { GUIDANCE_TOPICS } from '../src/home/lib/guidance-topics.mjs';
import { CORE_CHARACTER_CEILING, CORE_BYTE_CEILING } from '../src/home/lib/load-witness.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const corePath = path.join(root, 'src', 'claude', 'rules', 'core.md');
const core = fs.readFileSync(corePath, 'utf8');

test('the rules core routes the first order, context refresh and repeats', () => {
  assert.match(core, /Before the first task file, read `llm-bridge guidance order-start` and follow it/);
  assert.match(core, /Reuse it while in context/);
  assert.match(core, /Reread after compaction or a package update/);
  assert.match(core, /Derive the file boundary anew for each assignment/);
  assert.match(core, /Read `llm-bridge guidance order-next` before any repeat/);
  assert.match(core, /Never copy order rules into your own rules files/);
  assert.match(core, /If guidance fails, stop and show\s+its output to the operator/);
  assert.doesNotMatch(core, /operator vote|smallest complete set of paths/i);
});

// OW-150, 2026-12-22: a session with a long plan led one step itself and left the bridge idle.
test('the rules core puts the first useful order before workflow and call instructions', () => {
  const lines = core.split(/\r?\n/);
  const firstOrder = lines.indexOf(
    '- As orchestrator, look for and send the first useful, eligible bridge order before your own work or waiting.',
  );
  const workflow = lines.findIndex((line) => line.startsWith('- Before working with any bridge'));
  const call = lines.findIndex((line) => line.startsWith('- One line — `task file:'));
  assert.ok(firstOrder >= 0, 'the first useful order bullet must be a whole line');
  assert.ok(firstOrder < workflow, 'the first useful order bullet must precede the workflow bullet');
  assert.ok(firstOrder < call, 'the first useful order bullet must precede the task file call');
});

// OW-126 D1 requires the workflow even when a method poll comes before any order.
test('the rules core loads workflow before bridge work or a method poll', () => {
  assert.match(core, /^- Before working with any bridge or polling the operator on a method, run `llm-bridge guidance workflow` and follow it\.$/m);
});

// OW-075 A6a: readiness refusals now carry their next step in the runner's Action row.
test('the rules core follows the single Action row for every non-OK outcome', () => {
  assert.match(core,
    /For every non-OK call outcome, including pre-start refusals, follow the runner's single `Action:` row/);
  assert.doesNotMatch(core, /second line/i);
});

// Plan_80 E4: without this line every session reaches for retry: and rereads the whole task from zero.
test('the rules core tells retry: from resume:', () => {
  assert.match(core, /`retry:`[^.]*fresh thread[^.]*`resume:`[^.]*own Codex thread/);
});

// OW-143 D2 makes the bounded answer the first follow-up read.
test('the rules core sends unresolved replies to essence before the full report', () => {
  assert.match(core, /^- If the reply leaves a point open, run its `Essence:` command first\. Open the full report only if it stays open\.$/m);
});

test('the rules core stays under its token ceiling', () => {
  assert.ok(core.length <= CORE_CHARACTER_CEILING,
    `core.md has ${core.length} characters; the ceiling is ${CORE_CHARACTER_CEILING} (~600 tokens)`);
  const byteLength = Buffer.byteLength(core, 'utf8');
  assert.ok(byteLength <= CORE_BYTE_CEILING,
    `core.md has ${byteLength} UTF-8 bytes; the ceiling is ${CORE_BYTE_CEILING}`);
});

test('the rules core has no frontmatter, so the host loads it at session start', () => {
  assert.doesNotMatch(core, /^---\r?\n/);
  assert.doesNotMatch(core, /^paths\s*:/m);
});

test('the rules core names every dispatcher agent', () => {
  for (const agent of Object.keys(AGENTS)) assert.match(core, new RegExp(`\`${agent}\``), agent);
});

test('the rules core never names a run root', () => {
  assert.doesNotMatch(core, /codex-runs|\.lyupro|\.llm-bridge[\\/]|runs[\\/]/);
});

// Plan_64 B4: the always-loaded router must never send an orchestrator to a missing command.
test('every command named by the rules core is registered', () => {
  const registered = new Set(COMMANDS.map((command) => command.name));
  const named = [...core.matchAll(/`llm-bridge\s+(\w+)/g)].map((match) => match[1]);
  assert.ok(named.length > 0, 'the core must name its routing commands');
  for (const command of named) assert.ok(registered.has(command), `unregistered command: ${command}`);
});

test('the rules core and guidance table name exactly the same topics', () => {
  const named = new Set([...core.matchAll(/`llm-bridge guidance ([a-z][a-z-]*)`/g)]
    .map((match) => match[1]));
  const list = core.match(/`llm-bridge guidance <topic>`([\s\S]*?)`llm-bridge guidance`/);
  assert.ok(list, 'the core must list topics after the guidance routing instruction');
  for (const match of list[1].matchAll(/`([a-z][a-z-]*)`/g)) named.add(match[1]);
  for (const topic of named) assert.ok(Object.hasOwn(GUIDANCE_TOPICS, topic), `unknown topic: ${topic}`);
  for (const topic of Object.keys(GUIDANCE_TOPICS)) assert.ok(named.has(topic), `topic absent from core: ${topic}`);
});
