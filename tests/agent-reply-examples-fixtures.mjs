/** Loads installed prompt examples for the formatter and live attach comparisons in OW-098 D8. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { replacePlaceholders } from '../cli/manifest.mjs';

const installationRoot = fileURLToPath(new URL('..', import.meta.url));

export function promptSource(file) {
  return fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
}

export function installedExample(file, source = promptSource(file)) {
  const rendered = replacePlaceholders(source, installationRoot).replaceAll('\r\n', '\n');
  const sections = rendered.split('\nCorrect (runner output copied exactly):\n');
  assert.equal(sections.length, 2, `${file} must have exactly one Correct marker`);
  const blocks = [...sections[1].matchAll(/^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^\1[ \t]*$/gm)];
  assert.equal(blocks.length, 1, `${file} must have exactly one fenced block after the Correct marker`);
  return blocks[0][2].replace(/\n$/, '');
}
