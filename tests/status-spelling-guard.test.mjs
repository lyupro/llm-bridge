/**
 * OW-098 D9: duplicated status lists let a new status silently inherit the FAIL reply (OW-075 A5)
 * and left CAPACITY out of the hook (OW-074).
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { lex } from './order-guard/lexer.mjs';
import { findStatusSpellings, scanStatusSpellings } from './status-spelling-scan.mjs';
import { makeTempTree, removeTempTree } from './temp-tree.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const OWNER = 'src/home/lib/runner/recorded-statuses.mjs';

function* moduleFiles(dir) {
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const file = dir + entry.name;
    if (entry.isDirectory()) yield* moduleFiles(`${file}/`);
    else if (entry.isFile() && entry.name.endsWith('.mjs')) yield file;
  }
}

const productionFiles = [...moduleFiles('src/home/')].filter((file) => file !== OWNER).sort();

test('installed-home modules use the owner for recorded status values and routing', () => {
  const findings = scanStatusSpellings(ROOT, productionFiles);
  const locations = findings.map(({ file, line, rule, spelling }) => `${file}:${line} ${rule} ${spelling}`);
  assert.equal(findings.length, 0, `Use the owner in ${OWNER}.\n${locations.join('\n')}`);
});

test('the status scan reports exact findings in planted files', async () => {
  const fixtures = [
    ['comparison.mjs', "// Status comparison\nmeta.status === 'OK';", [[2, 'literal', 'OK']]],
    ['list.mjs', "const statuses = ['OK', 'FAIL'];", [[1, 'literal', 'OK'], [1, 'literal', 'FAIL']]],
    ['producer.mjs', "const meta = { status: 'LIMIT' };", [[1, 'literal', 'LIMIT']]],
    ['literal-case.mjs', "switch (s) {\n  case 'CAPACITY': break;\n}", [[2, 'literal', 'CAPACITY']]],
    ['member-case.mjs', 'switch (s) {\n  case RECORDED_STATUS.OK: break;\n}', [[2, 'switch', 'RECORDED_STATUS.OK']]],
    ['regex.mjs', 'const statuses = /(LIMIT|UNAVAILABLE)/;', [[1, 'regex', '/(LIMIT|UNAVAILABLE)/']]],
    ['anchored-regex.mjs', 'const statuses = /^(?:LIMIT|UNAVAILABLE)$/u;', [[1, 'regex', '/^(?:LIMIT|UNAVAILABLE)$/u']]],
    ['template.mjs', 'const status = `OK`;', [[1, 'literal', 'OK']]],
    ['chain.mjs', [
      '// Status routing',
      'if (s === RECORDED_STATUS.OK) { keep(); }',
      'else if (s === RECORDED_STATUS.FAIL) { drop(); }',
    ].join('\n'), [[2, 'chain', 'RECORDED_STATUS.OK, RECORDED_STATUS.FAIL']]],
    ['unbraced-chain.mjs', [
      'if (s === RECORDED_STATUS.OK)',
      '  if (ready) keep()',
      '  else wait()',
      'else if (s === RECORDED_STATUS.FAIL) drop();',
    ].join('\n'), [[1, 'chain', 'RECORDED_STATUS.OK, RECORDED_STATUS.FAIL']]],
    ['unknown-member.mjs', 'const status = RECORDED_STATUS.SUCCESS;', [[1, 'unknown-member', 'RECORDED_STATUS.SUCCESS']]],
  ];
  const root = makeTempTree('status-spelling-');
  try {
    for (const [file, source] of fixtures) writeFileSync(join(root, file), source, 'utf8');
    const expected = fixtures.flatMap(([file, , findings]) =>
      findings.map(([line, rule, spelling]) => ({ file, line, rule, spelling })));
    assert.deepEqual(scanStatusSpellings(root, fixtures.map(([file]) => file)), expected);
  } finally {
    await removeTempTree(root);
  }
});

test('the status scan allows owner definitions, prose, identifier keys, and single-status decisions', async () => {
  const source = [
    `const prose = "status must be 'OK'";`,
    `const notice = 'meta.json must record status "OK".';`,
    "// Ignore 'OK' and /(OK|FAIL)/ in comments.",
    "statusDispatch('x', { OK: () => 1, FAIL: () => 2, LIMIT: () => 3, UNAVAILABLE: () => 4, CAPACITY: () => 5 });",
    'const EXIT = { OK: 0, FAIL: 1 };',
    'function check(meta) { if (meta.status !== RECORDED_STATUS.OK) return; }',
    'if (waiting) wait(); else if (s === RECORDED_STATUS.OK) keep();',
    'if (s === RECORDED_STATUS.OK) keep(); else if (s !== RECORDED_STATUS.OK) wait();',
    'if (s === RECORDED_STATUS.OK) { if (s === RECORDED_STATUS.FAIL) drop(); } else if (waiting) wait();',
    'if (s === RECORDED_STATUS.OK) if (ready) keep(); else if (s === RECORDED_STATUS.FAIL) drop();',
    'if (s === RECORDED_STATUS.OK) keep()',
    'if (waiting) wait(); else if (s === RECORDED_STATUS.FAIL) drop();',
    'const proseTemplate = `status must be OK`;',
    'const escapedPipe = /OK\\|FAIL/;',
    'const characterClass = /[OK|FAIL]/;',
    'const longerNames = /(NOT_OK|FAILURE)/;',
  ].join('\n');
  const root = makeTempTree('status-spelling-decoys-');
  try {
    const file = 'decoys.mjs';
    writeFileSync(join(root, file), source, 'utf8');
    assert.deepEqual(scanStatusSpellings(root, [file]), []);
    assert.deepEqual(findStatusSpellings("const status = 'OK';", OWNER), []);
  } finally {
    await removeTempTree(root);
  }
});

test('every installed-home status dispatch table passes its load-time coverage check', async () => {
  const callers = productionFiles.filter((file) => {
    const { tokens } = lex(readFileSync(join(ROOT, file), 'utf8'));
    return tokens.some(({ value }, index) => value === 'statusDispatch' && tokens[index + 1]?.value === '(');
  });
  assert.ok(callers.includes('src/home/lib/runner/continuation.mjs'));
  assert.ok(callers.includes('src/home/lib/meta/reply.mjs'));
  await Promise.all(callers.map((file) =>
    assert.doesNotReject(() => import(pathToFileURL(join(ROOT, file)).href), file)));
});
