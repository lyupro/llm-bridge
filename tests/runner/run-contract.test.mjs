import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CLI_NAMES } from '../../src/home/lib/cli-names.mjs';
import { AGENTS } from '../../src/home/lib/write-meta.mjs';
import { EXIT, EXIT_SUMMARIES } from '../../src/home/lib/runner/exit-codes.mjs';
import { RUN_FLAGS, TASK_FILE_FLAG } from '../../src/home/lib/runner/run-flags.mjs';
import { renderRunContract } from '../../src/home/lib/runner/run-contract.mjs';

test('the contract header names the command and repository version', () => {
  const manifest = new URL('../../package.json', import.meta.url);
  const { version } = JSON.parse(readFileSync(manifest, 'utf8'));
  assert.equal(renderRunContract().split('\n')[0], `${CLI_NAMES[0]} run ${version}`);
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
  const rows = lines.slice(heading + 1);
  assert.deepEqual(rows.map((line) => line.replace(/^(  \d+) {2,}(\S+) {2,}/, '$1  $2  ')), entries.map(([name, code]) => (
    `  ${code}  ${name}  ${EXIT_SUMMARIES[name]}`
  )));
  const nameColumns = rows.map((line) => line.match(/^  \d+ +/)[0].length);
  const summaryColumns = entries.map(([name], index) => rows[index].length - EXIT_SUMMARIES[name].length);
  assert.equal(new Set(nameColumns).size, 1);
  assert.equal(new Set(summaryColumns).size, 1);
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
