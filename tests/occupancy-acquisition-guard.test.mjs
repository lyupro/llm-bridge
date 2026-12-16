import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { withTempTree } from './temp-tree.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SHIPPED = ['src', 'cli', 'bin', 'scripts'];
const ACQUISITION = 'src/home/lib/occupancy-acquisition.mjs';
const CORE = 'src/home/lib/occupancy-acquisition-core.mjs';
const REPAIR = 'src/home/lib/occupancy-repair.mjs';
const QUALIFICATION = 'src/home/lib/occupancy-qualification.mjs';
const EVIDENCE = 'src/home/lib/occupancy-evidence.mjs';
const GATE = 'WINDOWS_ADMISSION_OPEN';

// D51 allows dependencies on claim and evidence checks, but keeps issuance and repair inside acquisition.
const IMPORTERS = new Map([
  [path.basename(CORE), [ACQUISITION, REPAIR]],
  [path.basename(REPAIR), [ACQUISITION]],
  [path.basename(QUALIFICATION), null],
  [path.basename(EVIDENCE), null],
]);
const OWNERS = new Map([
  ['issueOccupancyQualification', [QUALIFICATION, CORE]],
  ['allowRebind', [CORE, REPAIR]],
  ['buildOccupancyEvidence', [EVIDENCE, CORE]],
]);

const TOKEN = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|#![^\r\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[$_\p{ID_Continue}]+|===?|!==?|(?:\|\||&&|\?\?|[+\-*/%&|^]|\*\*|>>>?|<<)=|\+\+|--|=>|[^\s]/gu;
const TEMPLATE_PART = /(?:\\[\s\S]|\$(?!{)|[^\x60\\$])*(\x60|\$\{|$)/y;
const REGEX_LITERAL = /\/(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^[/\\\r\n])+\/[a-z]*/iy;
const REGEX_PREFIX = new Set(['(', '[', '{', ',', ';', '=', '=>', ':', '?', 'return', 'throw', 'case', 'yield']);
const ASSIGNMENT = /^(?:=|\+\+|--|(?:\|\||&&|\?\?|[+\-*/%&|^]|\*\*|>>>?|<<)=)$/;

function sourceTokens(source) {
  const lexer = new RegExp(TOKEN);
  const template = new RegExp(TEMPLATE_PART);
  const regex = new RegExp(REGEX_LITERAL);
  const code = [];

  function readCode(inTemplate) {
    let braces = 0;
    let match;
    while ((match = lexer.exec(source)) !== null) {
      const [token] = match;
      if (/^(?:\/\/|\/\*|#!)/.test(token)) continue;
      if (inTemplate && token === '}' && braces === 0) return;
      if (token === '{') braces += 1;
      if (token === '}') braces -= 1;
      if (token === '\x60') {
        readTemplate(match.index);
        continue;
      }
      if (token === '/' && (code.length === 0 || REGEX_PREFIX.has(code.at(-1).text) || code.at(-1).text === '${')) {
        regex.lastIndex = match.index;
        const literal = regex.exec(source);
        if (literal) {
          code.push({ text: literal[0], index: match.index });
          lexer.lastIndex = regex.lastIndex;
          continue;
        }
      }
      code.push({ text: token, index: match.index });
    }
    // Keep an unterminated template interpolation from restarting the outer scanner.
    lexer.lastIndex = source.length;
  }

  function readTemplate(start) {
    template.lastIndex = lexer.lastIndex;
    let [part, end] = template.exec(source);
    if (end === '\x60') {
      code.push({ text: '\x60' + part, index: start });
    }
    while (end === '${') {
      lexer.lastIndex = template.lastIndex;
      code.push({ text: '${', index: lexer.lastIndex - 2 });
      readCode(true);
      code.push({ text: '}', index: lexer.lastIndex - 1 });
      template.lastIndex = lexer.lastIndex;
      [, end] = template.exec(source);
    }
    lexer.lastIndex = template.lastIndex;
  }

  readCode(false);
  return code;
}

function stringValue(token = '') {
  if (!/^['"\x60]/.test(token)) return undefined;
  return token.slice(1, -1).replace(/\\(?:\r?\n|(['"\x60\\/]))/g, (_, escaped) => escaped ?? '');
}

function referencedModule(tokens, index) {
  const kind = tokens[index];
  if (!['import', 'export', 'require'].includes(kind) || tokens[index - 1] === '.') return undefined;
  let cursor = index + 1;
  if (kind !== 'export' && tokens[cursor] === '(') {
    return stringValue(tokens[cursor + 1]);
  }
  if (kind === 'require') return undefined;
  if (kind === 'import') {
    const sideEffect = stringValue(tokens[cursor]);
    if (sideEffect !== undefined) return sideEffect;
    if (/^[$_\p{ID_Continue}]+$/u.test(tokens[cursor])) {
      cursor += 1;
      if (tokens[cursor] === ',') cursor += 1;
    }
  }
  if (tokens[cursor] === '{') {
    cursor = tokens.indexOf('}', cursor + 1);
    if (cursor === -1) return undefined;
    cursor += 1;
  } else if (tokens[cursor] === '*') {
    cursor += tokens[cursor + 1] === 'as' ? 3 : 1;
  } else if (kind === 'export') {
    return undefined;
  }
  return tokens[cursor] === 'from' ? stringValue(tokens[cursor + 1]) : undefined;
}

function isGateForwarding(tokens, key) {
  return (stringValue(tokens[key]) ?? tokens[key]) === 'windowsAdmissionOpen' &&
    tokens[key + 1] === ':' && tokens[key + 2] === GATE && [',', '}'].includes(tokens[key + 3]);
}

function assignsByDestructuring(tokens, index) {
  if (!['{', '[', ','].includes(tokens[index - 1]) || !['}', ']', ','].includes(tokens[index + 1])) return false;
  let depth = 0;
  for (let cursor = index + 1; cursor < tokens.length; cursor += 1) {
    const token = tokens[cursor];
    if (['{', '[', '('].includes(token)) depth += 1;
    if (['}', ']', ')'].includes(token)) {
      if (depth === 0) {
        // Repair defaults its parameter object to {}, which supplies no gate value.
        const emptyDefault = tokens[cursor + 2] === '{' && tokens[cursor + 3] === '}';
        return token !== ')' && tokens[cursor + 1] === '=' && !emptyDefault;
      }
      depth -= 1;
    }
  }
  return false;
}

function scanSource(file, source) {
  const code = sourceTokens(source);
  const tokens = code.map(({ text }) => text);
  const findings = new Set();
  const gates = [];

  for (const [index, token] of tokens.entries()) {
    const previous = tokens[index - 1];
    const next = tokens[index + 1];
    const moduleRef = referencedModule(tokens, index);
    if (moduleRef !== undefined) {
      const target = path.posix.basename(moduleRef.split(/[?#]/, 1)[0].replaceAll('\\', '/'));
      if (IMPORTERS.has(target)) {
        if (token === 'export') findings.add('re-export of ' + target);
        else if (IMPORTERS.get(target)?.includes(file) === false) findings.add('import of ' + target);
      }
    }

    // Include a quoted property key, subscript or ESM import name, as well as an identifier.
    const quotedName = previous === '[' || next === ':' || next === 'as' ? stringValue(token) : undefined;
    const name = quotedName ?? token;
    const owners = OWNERS.get(name);
    if (owners && !owners.includes(file)) findings.add('use of ' + name);

    if (name === 'windowsAdmissionOpen') {
      const operator = next === ']' ? tokens[index + 2] : next;
      const forwardsGate = file === ACQUISITION && isGateForwarding(tokens, index);
      if ((operator === ':' && !forwardsGate) || ASSIGNMENT.test(operator) || ['++', '--'].includes(previous) ||
          assignsByDestructuring(tokens, index)) {
        findings.add('assignment to windowsAdmissionOpen');
      }
    }
    if (name === GATE) {
      if (file !== ACQUISITION) {
        findings.add('use of ' + GATE + ' outside acquisition');
      } else if (previous === 'const' && next === '=' && ['false', 'true'].includes(tokens[index + 2]) &&
          endsInitializer(code, index + 2, source)) {
        gates.push(tokens[index + 2]);
      } else if (!isGateForwarding(tokens, index - 2)) {
        findings.add('unexpected use of ' + GATE);
      }
    }
  }
  if (file === ACQUISITION && gates.length !== 1) {
    findings.add('expected exactly one const boolean literal for ' + GATE);
  }
  return { findings: [...findings], gate: gates[0] };
}

function endsInitializer(code, index, source) {
  const next = code[index + 1];
  if (!next || [',', ';', '}'].includes(next.text)) return true;
  // An identifier starting another statement can terminate the declaration via ASI.
  return /^[$a-z_]\w*$/i.test(next.text) && !['in', 'instanceof'].includes(next.text) &&
    /[\r\n]/.test(source.slice(code[index].index + code[index].text.length, next.index));
}

function* shippedFiles(root, directory) {
  for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
    const file = directory + '/' + entry.name;
    if (entry.isDirectory()) yield* shippedFiles(root, file);
    else if (entry.isFile()) yield file;
  }
}

function scanShippedTree(root) {
  const findings = [];
  let gate;
  for (const directory of SHIPPED) {
    for (const file of shippedFiles(root, directory)) {
      const source = fs.readFileSync(path.join(root, file), 'utf8');
      if (!/\.[cm]?js$/i.test(file) && !/^#![^\r\n]*\bnode\b/.test(source)) continue;
      const result = scanSource(file, source);
      if (file === ACQUISITION) gate = result.gate;
      for (const finding of result.findings) findings.push({ file, finding });
    }
  }
  if (gate === undefined && !findings.some(({ file }) => file === ACQUISITION)) {
    findings.push({ file: ACQUISITION, finding: 'acquisition gate declaration is missing' });
  }
  return { findings, gate };
}

const shipped = scanShippedTree(ROOT);

test('D51 reserves acquisition, repair, issuance and evidence publication across shipped source', () => {
  assert.deepEqual(shipped.findings, []);
});

test('D51 production Windows admission stays closed until acceptance', () => {
  assert.equal(shipped.gate, 'false');
});

const binFixture = ['bin/issuer.cjs', "issuer['issueOccupancyQualification'](input);", 'use of issueOccupancyQualification'];
const scriptFixture = ['scripts/later.mjs', "await import('./occupancy-repair.mjs');", 'import of occupancy-repair.mjs'];
const forbidden = [
  ['src/alternate.mjs', "import { acquireOccupancyStorageCore } from './occupancy-acquisition-core.mjs';",
    'import of occupancy-acquisition-core.mjs'],
  ['cli/alternate.mjs', "await import('./occupancy-acquisition-core.mjs?cache=off');",
    'import of occupancy-acquisition-core.mjs'],
  [CORE, "import './occupancy-repair.mjs';", 'import of occupancy-repair.mjs'],
  ['cli/issuer.mjs', "import { issueOccupancyQualification as issue } from './occupancy-qualification.mjs';",
    'use of issueOccupancyQualification'],
  ['src/rebind.mjs', 'acquire({ allowRebind: true });', 'use of allowRebind'],
  ['src/evidence.mjs', "import { buildOccupancyEvidence as make } from './occupancy-evidence.mjs';",
    'use of buildOccupancyEvidence'],
  [ACQUISITION, "export { acquireOccupancyStorageCore as acquire } from './occupancy-acquisition-core.mjs';",
    're-export of occupancy-acquisition-core.mjs'],
  [REPAIR, "export * as core from './occupancy-acquisition-core.mjs';", 're-export of occupancy-acquisition-core.mjs'],
  [ACQUISITION, "export * from './occupancy-repair.mjs';", 're-export of occupancy-repair.mjs'],
  [CORE, "export { claimOccupancyQualification } from './occupancy-qualification.mjs';",
    're-export of occupancy-qualification.mjs'],
  [CORE, "export * from './occupancy-evidence.mjs';", 're-export of occupancy-evidence.mjs'],
  [ACQUISITION, 'acquire({ windowsAdmissionOpen: true });', 'assignment to windowsAdmissionOpen'],
  [CORE, 'const windowsAdmissionOpen = process.env.OPEN_WINDOWS;', 'assignment to windowsAdmissionOpen'],
  [REPAIR, 'options["windowsAdmissionOpen"] ??= config.openWindows;', 'assignment to windowsAdmissionOpen'],
  [REPAIR, 'const { windowsAdmissionOpen } = readConfig();', 'assignment to windowsAdmissionOpen'],
  [REPAIR, 'const WINDOWS_ADMISSION_OPEN = false;', 'use of WINDOWS_ADMISSION_OPEN outside acquisition'],
  binFixture,
  scriptFixture,
];

test('guard identifies each prohibited form and ignores the same text in line and block comments', () => {
  for (const [file, source, finding] of forbidden) {
    const declaration = file === ACQUISITION ? 'const WINDOWS_ADMISSION_OPEN = false;\n' : '';
    assert.ok(scanSource(file, declaration + source).findings.includes(finding), source);
    assert.deepEqual(scanSource(file, declaration + '// ' + source + '\n').findings, [], source);
    assert.deepEqual(scanSource(file, declaration + '/* ' + source + ' */').findings, [], source);
  }
  assert.deepEqual(scanSource('scripts/inventory.mjs', "const modulePath = 'src/home/lib/occupancy-repair.mjs';").findings, []);
  assert.deepEqual(scanSource(REPAIR, "import /* dependency */ { checkOccupancyAdmission } from './occupancy-acquisition-core.mjs';").findings, []);
});

test('guard scans template expressions and code after regex literals', () => {
  const source = [
    "const quote = /['\x60]/;",
    "const banner = \x60result: \x24{await import('./occupancy-repair.mjs')}\x60;",
    "const example = \x60import('./occupancy-acquisition-core.mjs')\x60;",
  ].join('\n');
  assert.deepEqual(scanSource('scripts/templates.mjs', source).findings, ['import of occupancy-repair.mjs']);
});

test('guard accepts either literal and rejects a missing, duplicate or derived gate declaration', () => {
  for (const literal of ['true', 'false']) {
    const source = [
      "import { acquireOccupancyStorageCore } from './occupancy-acquisition-core.mjs';",
      "import { repairOccupancyAccount } from './occupancy-repair.mjs';",
      'const WINDOWS_ADMISSION_OPEN = ' + literal,
      'acquireOccupancyStorageCore({ windowsAdmissionOpen: WINDOWS_ADMISSION_OPEN });',
    ].join('\n');
    assert.deepEqual(scanSource(ACQUISITION, source), { findings: [], gate: literal });
  }
  for (const source of [
    '',
    'let WINDOWS_ADMISSION_OPEN = false;',
    'const WINDOWS_ADMISSION_OPEN = process.env.OPEN_WINDOWS;',
    'const WINDOWS_ADMISSION_OPEN = false || config.openWindows;',
    'const WINDOWS_ADMISSION_OPEN = false; const WINDOWS_ADMISSION_OPEN = true;',
  ]) {
    assert.ok(scanSource(ACQUISITION, source).findings.includes(
      'expected exactly one const boolean literal for WINDOWS_ADMISSION_OPEN',
    ), source);
  }
});

test('guard visits executable files in bin and scripts', () =>
  withTempTree('occupancy-acquisition-guard-', (root) => {
    for (const directory of SHIPPED) fs.mkdirSync(path.join(root, directory));
    for (const [file, source] of [
      [ACQUISITION, 'const WINDOWS_ADMISSION_OPEN = false;'],
      binFixture,
      scriptFixture,
    ]) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), source, 'utf8');
    }
    assert.deepEqual(scanShippedTree(root).findings, [binFixture, scriptFixture]
      .map(([file, , finding]) => ({ file, finding })));
  }));
