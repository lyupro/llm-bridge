import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { COMMANDS } from '../../cli/command-registry.mjs';
import { CLI_NAMES } from '../../src/home/lib/cli-names.mjs';
import { RUN_ROW_KEYS } from '../../src/home/lib/meta/run-rows.mjs';
import { orderInputName } from '../../src/home/lib/order-schema.mjs';
import { attachLine, repeatHintLine, runLine, savedReplyNotice, startedLine } from '../../src/home/lib/run-receipts.mjs';
import { AGENTS, exitCodeFor } from '../../src/home/lib/write-meta.mjs';
import { EXIT, EXIT_SUMMARIES } from '../../src/home/lib/runner/exit-codes.mjs';
import { NO_WAIT_FLAG, RUN_FLAGS, TASK_FILE_FLAG } from '../../src/home/lib/runner/run-flags.mjs';
import { renderRunContract } from '../../src/home/lib/runner/run-contract.mjs';

test('the contract header names the command and repository version', () => {
  const manifest = new URL('../../package.json', import.meta.url);
  const { version } = JSON.parse(readFileSync(manifest, 'utf8'));
  assert.equal(renderRunContract().split('\n')[0], `${CLI_NAMES[0]} run ${version}`);
});

test('the version option omits only the contract header', () => {
  assert.equal(renderRunContract({ version: false }), renderRunContract().split('\n').slice(1).join('\n'));
});

test('the contract usage lists flags in owner order with the required argument notation', () => {
  const usage = RUN_FLAGS.map(({ name, boolean }) => {
    if (boolean) return `[--${name}]`;
    const value = name === TASK_FILE_FLAG.name ? '"<absolute-path>"' : `<${name}>`;
    return `--${name} ${value}`;
  });
  assert.equal(renderRunContract().split('\n')[1], `Usage: ${CLI_NAMES[0]} run ${usage.join(' ')}`);
});

test('the contract lists flag summaries and agent types in owner order', () => {
  const sections = renderRunContract().split('\n\n');
  const lines = sections[1].split('\n');
  assert.deepEqual(lines.map((line) => line.replace(/^(  --\S+) {2,}/, '$1  ')), [
    'Flags:',
    ...RUN_FLAGS.map(({ name, summary }) => `  --${name}  ${summary}`),
  ]);
  const summaryColumns = RUN_FLAGS.map(({ summary }, index) => lines[index + 1].length - summary.length);
  assert.equal(new Set(summaryColumns).size, 1);
  assert.equal(sections[2], `Agent types: ${Object.keys(AGENTS).join(', ')}`);
});

test('the contract lists each exit code once with its summary in numeric order', () => {
  const lines = renderRunContract().split('\n');
  const heading = lines.indexOf('Exit codes:');
  assert.ok(heading > lines.findIndex((line) => line.startsWith('Agent types:')));
  const entries = Object.entries(EXIT).sort(([, left], [, right]) => left - right);
  const rows = lines.slice(heading + 1, lines.indexOf('', heading + 1));
  assert.deepEqual(rows.map((line) => line.replace(/^(  \d+) {2,}(\S+) {2,}/, '$1  $2  ')), entries.map(([name, code]) => (
    `  ${code}  ${name}  ${EXIT_SUMMARIES[name]}`
  )));
  const nameColumns = rows.map((line) => line.match(/^  \d+ +/)[0].length);
  const summaryColumns = entries.map(([name], index) => rows[index].length - EXIT_SUMMARIES[name].length);
  assert.equal(new Set(nameColumns).size, 1);
  assert.equal(new Set(summaryColumns).size, 1);
});

test('the contract names the no-wait flag and pending outcome in the repeat section', () => {
  const sections = renderRunContract().split('\n\n');
  const repeat = sections.find((section) => section.startsWith('First call and repeat:\n'));
  const [pending] = Object.entries(EXIT).find(([, code]) => code === EXIT.PENDING);
  assert.ok(repeat.split('\n').some((line) => line.includes(`--${NO_WAIT_FLAG.name}`) && line.includes(pending)));
});

test('the contract renders its receipt examples from the run receipts owner (OW-098 D6)', () => {
  const sections = renderRunContract().split('\n\n');
  const receipts = sections.find((section) => section.startsWith('Receipts:\n'));
  assert.equal(receipts, [
    'Receipts:',
    '  Read these receipt and notice lines from stdout:',
    `  ${runLine('<run-dir>', '<order-id>', '<run-id>')}`,
    `  ${startedLine({ agent: '<agent>', slug: '<slug>', orderId: '<order-id>', workerPid: '<worker-pid>' })}`,
    `  ${repeatHintLine(orderInputName('order id'))}`,
    `  ${attachLine('<run-dir>', '<order-id>', '<started>', '<run-id>')}`,
    `  ${savedReplyNotice('<started>')}`,
    '  The run-id field is printed only for an attempt with a recorded ID, always appears last, and supplies the <runId> accepted by llm-bridge runs show <project> <runId> --json.',
  ].join('\n'));
});

test('the contract separates recorded statuses from call outcomes in exit code order', () => {
  const entries = Object.entries(EXIT).sort(([, left], [, right]) => left - right);
  const recorded = entries.filter(([name]) => {
    try {
      exitCodeFor(name);
      return true;
    } catch {
      return false;
    }
  }).map(([name]) => name);
  const outcomes = entries.map(([name]) => name).filter((name) => !recorded.includes(name));
  const sections = renderRunContract().split('\n\n');
  const statuses = sections.find((section) => section.startsWith('Recorded statuses:\n'));
  assert.equal(statuses, [
    'Recorded statuses:',
    `  ${recorded.join(', ')}`,
    `  ${outcomes.join(', ')} are call outcomes and are never recorded statuses.`,
  ].join('\n'));
});

test('the contract renderer classifies exits without catching errors (OW-098 D9)', () => {
  const module = new URL('../../src/home/lib/runner/run-contract.mjs', import.meta.url);
  const source = readFileSync(module, 'utf8');
  assert.doesNotMatch(source, /\bcatch\s*(?:\(|\{)/);
  assert.doesNotMatch(source, /\bexitCodeFor\b/);
});

test('the contract names the projects JSON command in the run rows section', () => {
  const sections = renderRunContract().split('\n\n');
  const rows = sections.find((section) => section.startsWith('Run rows:\n'));
  assert.ok(rows.includes(`${CLI_NAMES[0]} projects --json`));
});

test('the contract lists JSON run row keys in owner order', () => {
  const sections = renderRunContract().split('\n\n');
  const rows = sections.find((section) => section.startsWith('Run rows:\n'));
  assert.ok(rows.split('\n').includes(`  ${RUN_ROW_KEYS.join(', ')}`));
  assert.ok(rows.split('\n').includes('  Keys are only ever added.'));
});

test('the run rows section gives callers the order lookup rules (OW-098 D13 and D35)', () => {
  const sections = renderRunContract().split('\n\n');
  const rows = sections.find((section) => section.startsWith('Run rows:\n'));
  const orderIdKey = RUN_ROW_KEYS.find((key) => key === 'order_id');
  assert.deepEqual(rows.split('\n').slice(4), [
    `  ${CLI_NAMES[0]} projects <project> --json --order <id> returns rows whose ${orderIdKey}`,
    '  equals <id> exactly (case-sensitive, after trimming whitespace from <id>), plus every row',
    `  whose ${orderIdKey} is null, in folder-name order. It never picks a latest run.`,
    '  For a sealed attempt, the order comes from the stored record that runs show prints.',
    `  A row with ${orderIdKey} null is a run folder whose order could not be read or a sealed`,
    '  attempt recorded without an order.',
    '  Stop and inspect that folder before acting on the order.',
    `  [] means every run folder of the project was listed and each had a readable ${orderIdKey}`,
    '  different from <id>.',
    '  Exit 1 (unknown project, a project folder that cannot be listed, or an installed home',
    '  without the filter) prints no rows. Never read it as [].',
  ]);

  const module = new URL('../../src/home/lib/runner/run-contract.mjs', import.meta.url);
  const source = readFileSync(module, 'utf8');
  assert.match(source, /\$\{CLI_NAMES\[0\]\} projects <project> --json --order <id>/);
  assert.match(source, /const orderIdKey = RUN_ROW_KEYS\[\d+\];/);
  assert.doesNotMatch(source, /\border_id\b/);
});

test('the contract omits missing values outside run rows and names only registered commands', () => {
  const contract = renderRunContract();
  const otherSections = contract.split('\n\n').filter((section) => !section.startsWith('Run rows:\n'));
  assert.doesNotMatch(contract, /undefined/);
  assert.doesNotMatch(otherSections.join('\n\n'), /null/);
  assert.doesNotMatch(contract, /codex-runs|\.lyupro|\.llm-bridge[\\/]|runs[\\/]/);
  const registered = new Set(COMMANDS.map(({ name }) => name));
  for (const [mention, name] of contract.matchAll(/\bllm-bridge ([\w-]+)\b/g)) {
    assert.ok(registered.has(name), `Unregistered command: ${mention}`);
  }
});

test('the success summary distinguishes launch from a finished run (OW-098 D5)', () => {
  assert.notEqual(EXIT_SUMMARIES.OK.trim(), 'The run artifacts confirm the contract.');
});

test('the frozen exit summaries cover exactly the exit names', () => {
  assert.ok(Object.isFrozen(EXIT_SUMMARIES));
  assert.deepEqual(Object.keys(EXIT_SUMMARIES).sort(), Object.keys(EXIT).sort());
  for (const [name, summary] of Object.entries(EXIT_SUMMARIES)) {
    assert.ok(typeof summary === 'string' && summary.trim(), name);
  }
});

test('the contract renderer leaves names and exit numbers in their owners (OW-098 D3)', () => {
  const module = new URL('../../src/home/lib/runner/run-contract.mjs', import.meta.url);
  const source = readFileSync(module, 'utf8');
  const names = [
    ...CLI_NAMES,
    ...CLI_NAMES.map((name) => `${name} run`),
    ...RUN_FLAGS.map(({ name }) => name),
    ...Object.keys(AGENTS),
    ...Object.keys(EXIT),
  ];
  for (const name of names) {
    for (const quote of ["'", '"', '`']) {
      const literal = `${quote}${name}${quote}`;
      assert.ok(!source.includes(literal), `Duplicated owner name ${literal}`);
    }
  }
  const codes = new Set(Object.values(EXIT));
  for (const [literal, , digits] of source.matchAll(/(['"`])(\d+)\1/g)) {
    assert.ok(!codes.has(Number(digits)), `Duplicated exit code ${literal}`);
  }
});
