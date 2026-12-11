import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const MUTATION = 'src/home/lib/occupancy-mutation.mjs';
const OCCUPANCY_LITERAL = /(['"`])occupancy\1/;
const TRIVIA = String.raw`(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*)*`;
const OCCUPANCY_ARGUMENT = new RegExp(`^${TRIVIA}${OCCUPANCY_LITERAL.source}${TRIVIA},`);

function callsOccupancyByteWriter(source) {
  for (const call of source.matchAll(/\bwriteHomeBytesAtomic\s*\(/g)) {
    const args = source.slice(call.index + call[0].length);
    let depth = 0;
    for (const token of args.matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|[()[\]{},]/g)) {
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

function scanSource(file, source) {
  if (file === MUTATION) return source.includes('mkdir') ? ['directory creation in mutation module'] : [];

  // The shared writer definitions are permitted by D46. Check invocation sites.
  const calls = source.replace(/\bfunction\s+(?:createOccupancyWriter|writeHomeJsonAtomic|writeHomeBytesAtomic)\s*\(/g, '(');
  const findings = [];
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
  assert.deepEqual([...scanTree('src'), ...scanTree('cli')], []);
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
