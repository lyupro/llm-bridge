/** Regressions for the OW-137 prose address rules in the letters of 2026-12-13 and 2026-12-14. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createCitationCheck } from '../../src/home/lib/meta/citation-check.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const repoRoot = makeTempTree('citation-address-');
const specialPaths = [
  'pkg/Move&Maps/x.src',
  'pkg/with space/x.src',
  'pkg/with   several  spaces/x.src',
  'pkg/!important/#tag/x.src',
  'pkg/with(parentheses)/x.src',
  'pkg/with,comma/x.src',
  'pkg/карты/файл.src',
  'pkg/name+tag@host/x.src',
  'pkg/dir with space(end),here/x.src',
];

for (const [file, lines] of [
  ...specialPaths.map((file) => [file, 5]),
  ['Maps/x.src', 2],
  ['pkg/fight/CombatSys 3.0/x.inc', 2],
  ['3.0/x.inc', 1],
  ['pkg/outside space/x.src', 1],
  ['a', 1],
  ['b', 2],
  ['plain b', 3],
  ['major,b', 3],
]) {
  const absolute = path.join(repoRoot, file);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, 'line\n'.repeat(lines), 'utf8');
}

function checker(allowedPaths = ['.']) {
  const problems = [];
  const checks = createCitationCheck({
    repoRoot, allowedPaths, reportProblem: (key, values) => problems.push({ key, ...values }),
  });
  return { ...checks, problems };
}

function problem(key, label, values = {}) {
  return { key, field: 'notes', label, ...values };
}

test('resolves whole unquoted paths at line start, after a word, and in parentheses', () => {
  const { checkProse, problems } = checker();
  const expected = [];
  for (const file of specialPaths) {
    for (const text of [`${file}:5`, `See ${file}:5.`, `See (${file}:5)`]) {
      checkProse('notes', text);
      checkProse('notes', text.replace(`${file}:5`, `${file}:6`));
      expected.push(problem('citation-line-range', `${file}:6`, { count: 5 }));
    }
  }
  assert.deepEqual(problems, expected);
});

test('reports the whole missing ampersand path even when its tail is a real file', () => {
  const { checkProse, problems } = checker();
  checkProse('notes', 'See pkg/Nope&Maps/x.src:2.');
  assert.deepEqual(problems, [problem('citation-existing-file', 'pkg/Nope&Maps/x.src:2')]);
});

test('prefers the longer spaced path when the preceding word names a directory', () => {
  const { checkProse, problems } = checker();
  checkProse('notes', 'See pkg/fight/CombatSys 3.0/x.inc:2.');
  assert.deepEqual(problems, []);
  checkProse('notes', 'See pkg/fight/CombatSys 3.0/x.inc:3.');
  assert.deepEqual(problems, [
    problem('citation-line-range', 'pkg/fight/CombatSys 3.0/x.inc:3', { count: 2 }),
  ]);
});

test('tries delimiter suffixes longest first and preserves a whole file after ordinary prose', () => {
  const { checkProse, problems } = checker();
  checkProse('notes', 'key=major,b:3 and plain b:3');
  assert.deepEqual(problems, [problem('citation-line-range', 'b:3', { count: 2 })]);
});

test('finds citations in a sentence and next to prose and Markdown delimiters', () => {
  const cases = [
    ['See a:1 and b:2.', 'a:1', 'b:2'],
    ['a:1,b:2', 'a:1', 'b:2'],
    ['(a:1)', 'a:1'],
    ['**a:1**', 'a:1'],
    ['key=a:1', 'a:1'],
    ['[reference](a:1)', 'a:1'],
    ['ref->a:1;ref—b:2', 'a:1', 'b:2'],
  ];
  for (const [text, ...labels] of cases) {
    const { checkProse, problems } = checker(['pkg']);
    checkProse('notes', text);
    assert.deepEqual(problems, labels.map((label) => problem('citation-allowed-path', label)), text);
  }
});

test('keeps quoted paths and splits a quotation containing several citations', () => {
  const { checkProse, problems } = checker(['pkg']);
  checkProse('notes', 'See `pkg/with space/x.src:2` and "a:1, b:2" or \'See a:1\'.');
  checkProse('notes', '"pkg/missing space/x.src:2"');
  checkProse('notes', '"See https://example.com:443 and b:2"');
  assert.deepEqual(problems, [
    problem('citation-allowed-path', 'a:1'),
    problem('citation-allowed-path', 'b:2'),
    problem('citation-allowed-path', 'a:1'),
    problem('citation-existing-file', 'pkg/missing space/x.src:2'),
    problem('citation-allowed-path', 'b:2'),
  ]);
});

test('keeps D7 claims and ignores bare names, times, ratios, hosts, and URLs', () => {
  const { checkProse, problems } = checker();
  checkProse('notes', 'missing.src:4 at 00:05 with 3:1 on localhost:8080 or api.example.com:443');
  checkProse('notes', 'UTC+03:00 and 2026-12-16T00:05 and 2026-12-16T00:05:12Z');
  checkProse('notes', 'http://localhost:8080 and (https://example.com:443/path:1)');
  checkProse('notes', "https://example.com/q='pkg/missing.src:4'");
  checkProse('notes', 'pkg/missing.src:4 and pkg/:2abc or pkg/:2- and pkg/:2:3z');
  checkProse('notes', 'pkg/missing/:1 comment/pkg/(:2');
  assert.deepEqual(problems, [
    problem('citation-existing-file', 'pkg/missing.src:4'),
    problem('citation-existing-file', 'pkg/missing/:1'),
  ]);
});

test('preserves scope and line-range diagnostics for unquoted paths with spaces', () => {
  const { checkProse, problems } = checker(['pkg/with space']);
  checkProse('notes', 'See (pkg/outside space/x.src:1) and pkg/with space/x.src:1-9.');
  assert.deepEqual(problems, [
    problem('citation-allowed-path', 'pkg/outside space/x.src:1'),
    problem('citation-line-range', 'pkg/with space/x.src:1-9', { count: 5 }),
  ]);
});

function countFsCalls({ mock }) {
  return Object.fromEntries(
    ['realpathSync', 'statSync', 'readFileSync', 'readdirSync', 'opendirSync'].map((method) =>
      [method, mock.method(fs, method).mock]),
  );
}

function callTotals(calls) {
  return Object.fromEntries(Object.entries(calls).map(([name, mock]) => [name, mock.callCount()]));
}

test('repeats an address 500 times with the same filesystem calls as one', (t) => {
  const calls = countFsCalls(t);
  const { checkProse, checkEvidence, problems } = checker();
  const file = 'pkg/with space/x.src';
  checkProse('notes', `${file}:2`);
  const first = callTotals(calls);
  checkProse('notes', `${file}:2\n`.repeat(500));
  checkEvidence('evidence', [{ file: './' + file, line_start: 2, line_end: 2 }]);
  assert.deepEqual(callTotals(calls), first);
  assert.equal(first.readFileSync, 1);
  assert.equal(calls.realpathSync.calls.filter(({ arguments: args }) => args[0] === repoRoot).length, 1);
  assert.equal(first.readdirSync, 0);
  assert.equal(first.opendirSync, 0);
  assert.deepEqual(problems, []);
});

test('caps the answer at 64 word extensions while checking later mandatory claims', (t) => {
  const calls = countFsCalls(t);
  const { checkProse, problems } = checker();
  const before = calls.realpathSync.callCount();
  for (let i = 0; i < 200; i++) checkProse('notes', `lead${i} missing${i}:1`);
  checkProse('notes', 'pkg/missing.src:2');
  assert.equal(calls.realpathSync.callCount() - before, 200 + 64 + 1);
  assert.deepEqual(problems, [problem('citation-existing-file', 'pkg/missing.src:2')]);
});

test('caps one address at eight word extensions', (t) => {
  const calls = countFsCalls(t);
  const { checkProse, problems } = checker();
  const before = calls.realpathSync.callCount();
  checkProse('notes', 'zero one two three four five six seven eight nine missing:1');
  assert.equal(calls.realpathSync.callCount() - before, 1 + 8);
  assert.deepEqual(problems, []);
});

test('checks a 200000-character line without probing a truncated word', (t) => {
  const calls = countFsCalls(t);
  const { checkProse, problems } = checker(['pkg']);
  const before = calls.realpathSync.callCount();
  const suffix = ' missing:1,a:1';
  checkProse('notes', 'x'.repeat(200000 - suffix.length) + suffix);
  assert.equal(calls.realpathSync.callCount() - before, 1 + 2);
  assert.deepEqual(problems, [problem('citation-allowed-path', 'a:1')]);
});

test('caps the answer at 64 earlier delimiter cuts while judging the text after the last one', (t) => {
  const calls = countFsCalls(t);
  const { checkProse, problems } = checker();
  const before = calls.realpathSync.callCount();
  for (let i = 0; i < 100; i++) checkProse('notes', `k${i},l${i},m${i},n${i}:1`);
  checkProse('notes', 'x,y,pkg/missing.src:2');
  // Per address: the whole run and the text after its last delimiter; 64 earlier cuts are shared.
  assert.equal(calls.realpathSync.callCount() - before, 101 * 2 + 64);
  assert.deepEqual(problems, [problem('citation-existing-file', 'pkg/missing.src:2')]);
});
