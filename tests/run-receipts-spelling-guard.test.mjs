/** OW-098 D6 keeps receipt syntax in one owner so readers and printers cannot drift apart. */
// Module names are guarded separately in tests/receipt-module-names.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { maskComments } from './order-spelling-scan.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const OWNER = 'src/home/lib/run-receipts.mjs';
const FORBIDDEN = Object.freeze([
  /RUN=/g,
  /ATTACH=/g,
  /CONTINUED=/g,
  /order-id=/g,
  /started=/g,
  /(?<=["'`])STARTED /g,
  /\((?:\?:)?(?:RUN\|ATTACH|ATTACH\|RUN)\)=/g,
  /no new work was started/g,
  /--no-wait never starts a new run/g,
  /continued automatically in the same Codex thread/g,
  /repeat the identical command with the same/g,
]);

function findReceiptSpellings(source, file) {
  const code = maskComments(source);
  const findings = [];
  for (const pattern of FORBIDDEN) {
    for (const match of code.matchAll(pattern)) {
      const line = code.slice(0, match.index).split('\n').length;
      findings.push({ file, line, spelling: match[0] });
    }
  }
  return findings;
}

function* moduleFiles(dir) {
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const file = dir + entry.name;
    if (entry.isDirectory()) yield* moduleFiles(`${file}/`);
    else if (entry.isFile() && entry.name.endsWith('.mjs')) yield file;
  }
}

test('production modules import receipt syntax from its owner', () => {
  const findings = [];
  for (const dir of ['src/', 'cli/', 'bin/', 'scripts/']) {
    for (const file of moduleFiles(dir)) {
      if (file === OWNER) continue;
      const source = readFileSync(join(ROOT, file), 'utf8');
      findings.push(...findReceiptSpellings(source, file));
    }
  }
  const locations = findings.map(({ file, line, spelling }) => `${file}:${line} ${JSON.stringify(spelling)}`);
  assert.equal(findings.length, 0, `Import the line from ${OWNER}.\n${locations.join('\n')}`);
});

test('the receipt scan reports duplicate printers, readers, and notices with their source lines', () => {
  const file = 'planted.mjs';
  const source = [
    '// Ignore RUN= here',
    'const print = `ATTACH=${dir} order-id=${id}`;',
    'const read = /^(?:RUN|ATTACH)=([^ ]+)/;',
    "const started = 'STARTED agent=';",
    "const notice = '--no-wait never starts a new run.';",
  ].join('\n');
  assert.deepEqual(findReceiptSpellings(source, file), [
    { file, line: 2, spelling: 'ATTACH=' },
    { file, line: 2, spelling: 'order-id=' },
    { file, line: 4, spelling: 'STARTED ' },
    { file, line: 3, spelling: '(?:RUN|ATTACH)=' },
    { file, line: 5, spelling: '--no-wait never starts a new run' },
  ]);
});

test('the receipt scan ignores comments, ordinary prose, module names, and keys', () => {
  const source = [
    'const prose = "Check the order id after the run started"; // `ATTACH=${dir} order-id=${id}`',
    '/* const read = /^(?:RUN|ATTACH)=([^ ]+)/;',
    "   const started = 'STARTED agent=';",
    "   const notice = '--no-wait never starts a new run'; */",
    "import './stdout-receipts.mjs';",
    'const run = { startedAt: Date.now() };',
  ].join('\n');
  assert.deepEqual(findReceiptSpellings(source, 'decoys.mjs'), []);
});
