import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const MUTATION = 'src/home/lib/occupancy-mutation.mjs';
const REPAIR = 'src/home/lib/occupancy-repair.mjs';
const OCCUPANCY_LITERAL = /(['"`])occupancy\1/;
const TRIVIA = String.raw`(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*)*`;
const OCCUPANCY_ARGUMENT = new RegExp(`^${TRIVIA}${OCCUPANCY_LITERAL.source}${TRIVIA},`);
const ARGUMENT_TOKEN = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|[()[\]{},]/g;

function callsOccupancyByteWriter(source) {
  for (const call of source.matchAll(/\bwriteHomeBytesAtomic\s*\(/g)) {
    const args = source.slice(call.index + call[0].length);
    let depth = 0;
    for (const token of args.matchAll(ARGUMENT_TOKEN)) {
      const value = token[0];
      if (value === ',' && depth === 0) {
        if (OCCUPANCY_ARGUMENT.test(args.slice(token.index + 1))) return true;
        break;
      }
      if ('([{'.includes(value)) depth += 1;
      if (')]}'.includes(value)) {
        if (depth === 0) break;
        depth -= 1;
      }
    }
  }
  return false;
}

function callsOccupancyMkdir(source, calls) {
  for (const call of calls) {
    const args = source.slice(call.index + call[0].length);
    let depth = 0;
    for (const [value] of args.matchAll(ARGUMENT_TOKEN)) {
      if (/^(['"`])occupancy\1$/.test(value)) return true;
      if ('([{'.includes(value)) depth += 1;
      if (')]}'.includes(value)) {
        if (depth === 0) break;
        depth -= 1;
      }
    }
  }
  return false;
}

function scanSource(file, source) {
  if (file === MUTATION) return source.includes('mkdir') ? ['directory creation in mutation module'] : [];

  // The shared writer definitions are permitted by D46. Check invocation sites.
  const calls = source.replace(/\bfunction\s+(?:createOccupancyWriter|writeHomeJsonAtomic|writeHomeBytesAtomic)\s*\(/g, '(');
  const findings = [];
  const mkdirCalls = [...calls.matchAll(/\bmkdirSync\s*\(/g)];
  if (file === REPAIR) {
    if (mkdirCalls.length !== 1) findings.push('expected one mkdirSync in repair module');
    // D46 reserves publication to the mutation module, including calls through imported aliases.
    if (/\bwriteHomeJsonAtomic\b/.test(calls)) findings.push('occupancy JSON publication');
    if (/\bwriteHomeBytesAtomic\b/.test(calls)) findings.push('occupancy bytes publication');
    if (/\bwriter\s*\.\s*(?!mkdirSync\b)\w+\s*\(/.test(calls)) findings.push('direct writer call outside directory creation');
    return findings;
  }

  if (callsOccupancyMkdir(calls, mkdirCalls)) findings.push('occupancy directory creation outside repair');
  if (/(['"`])(?:[^'"`\r\n]*[/\\])?occupancy-writer\.mjs(?:[?#][^'"`\r\n]*)?\1/.test(source)) {
    findings.push('occupancy writer import');
  }
  if (/\bcreateOccupancyWriter\s*\(/.test(calls)) findings.push('occupancy writer factory call');
  if (/\bwriteHomeJsonAtomic\s*\(/.test(calls) && OCCUPANCY_LITERAL.test(source)) {
    findings.push('occupancy JSON publication');
  }
  if (callsOccupancyByteWriter(calls)) findings.push('occupancy bytes publication');
  return findings;
}

function* scanTree(directory) {
  for (const entry of fs.readdirSync(path.join(ROOT, directory), { withFileTypes: true })) {
    const file = `${directory}/${entry.name}`;
    if (entry.isDirectory()) yield* scanTree(file);
    if (entry.isFile()) {
      for (const finding of scanSource(file, fs.readFileSync(path.join(ROOT, file), 'utf8'))) {
        yield `${file} — ${finding}`;
      }
    }
  }
}

test('only the mutation module can publish occupancy records under D46', () => {
  assert.deepEqual(['src', 'cli', 'bin', 'scripts'].flatMap((directory) => [...scanTree(directory)]), []);
});

test('guard reports a second publisher, a writer alias and directory creation', () => {
  assert.deepEqual(scanSource('src/second.mjs', "writeHomeJsonAtomic(writer, 'occupancy', target, record);"), [
    'occupancy JSON publication',
  ]);
  assert.deepEqual(scanSource('cli/alias.mjs', "import { createOccupancyWriter as make } from '../src/home/lib/occupancy-writer.mjs';"), [
    'occupancy writer import',
  ]);
  assert.deepEqual(scanSource(MUTATION, "writer.mkdirSync('occupancy', root);"), ['directory creation in mutation module']);
});

test('guard reports factory calls and bytes publication through a nested writer expression', () => {
  assert.deepEqual(scanSource('src/factory.mjs', 'createOccupancyWriter({ root });'), ['occupancy writer factory call']);
  assert.deepEqual(scanSource('cli/bytes.mjs', "writeHomeBytesAtomic(getWriter(resolveRoot(root), args),\n  /* id */ 'occupancy', file, bytes);"), [
    'occupancy bytes publication',
  ]);
  assert.deepEqual(scanSource('cli/other.mjs', "writeHomeBytesAtomic(writer, 'other', file, bytes);\nconst flag = 'occupancy';"), []);
});

test('repair may create the directory once and publishes only through the mutation module', () => {
  const creation = "import { createOccupancyWriter } from './occupancy-writer.mjs';\n"
    + "const writer = createOccupancyWriter({ root });\nwriter.mkdirSync('occupancy', root);";
  assert.deepEqual(scanSource(REPAIR, creation), []);
  assert.deepEqual(scanSource(REPAIR, ''), ['expected one mkdirSync in repair module']);
  assert.deepEqual(scanSource(REPAIR, `${creation}\nwriter.mkdirSync('occupancy', root);`), [
    'expected one mkdirSync in repair module',
  ]);
  assert.deepEqual(scanSource(REPAIR, `${creation}\nwriteHomeJsonAtomic(writer, id, file, record);`), [
    'occupancy JSON publication',
  ]);
  assert.deepEqual(scanSource(REPAIR, `${creation}\nwriteHomeBytesAtomic(writer, id, file, bytes);`), [
    'occupancy bytes publication',
  ]);
  assert.deepEqual(scanSource(REPAIR, `${creation}\nimport { writeHomeJsonAtomic as publish } from './atomic-json.mjs';\npublish(writer, id, file, record);`), [
    'occupancy JSON publication',
  ]);
  assert.deepEqual(scanSource(REPAIR, `${creation}\nwriter.renameSync('occupancy', from, to);`), [
    'direct writer call outside directory creation',
  ]);
});

test('guard rejects occupancy directory creation outside repair', () => {
  assert.deepEqual(scanSource('src/other.mjs', "writer.mkdirSync(/* registered id */ 'occupancy', root);"), [
    'occupancy directory creation outside repair',
  ]);
  assert.deepEqual(scanSource('cli/other.mjs', "fs.mkdirSync(path.join(root, 'occupancy'));"), [
    'occupancy directory creation outside repair',
  ]);
  assert.deepEqual(scanSource('src/other.mjs', "writer.mkdirSync('other', root);\nconst flag = 'occupancy';"), []);
});
