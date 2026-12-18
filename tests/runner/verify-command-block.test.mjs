/** Guards OW-141 command boundaries from the task document through the build prompt. */
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { parseTaskDocument } from '../../src/home/lib/runner/task-file.mjs';
import { assembleTaskPrompt } from '../../src/home/lib/runner/task-prompt.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const REPORT_LINE = '  Put the command actually run in verify_command and whether it passed in verify_passed.';

function instructionLines(document, verify = parseTaskDocument(document).verify) {
  const repoRoot = makeTempTree('verify-command-block-');
  const { bytes, offset, length } = assembleTaskPrompt({
    body: Buffer.from(document, 'utf8'),
    opts: { agent: 'codex-build', scopePatterns: ['src/example.mjs'], verify },
    questions: [],
    repoRoot,
    hostConventionsFile: path.join(repoRoot, 'conventions.md'),
  });
  const suffix = bytes.subarray(offset + length).toString('utf8');
  const heading = '## Instructions for Codex\n\n';
  const start = suffix.indexOf(heading);
  assert.notEqual(start, -1);
  return suffix.slice(start + heading.length).split('\n');
}

const commands = [
  ['trailing hyphen', 'npx.cmd vitest run src/live-switch-'],
  ['trailing dot', 'node --test .'],
  ['double quotes', 'node --test "tests/a b.test.mjs"'],
  ['backticks', 'echo `date`'],
  ['dollar and ampersand', 'echo "$&"'],
  ['non-ASCII letters', 'node --test tests/café-東京.test.mjs'],
];

for (const [label, command] of commands) {
  test(`codex-build preserves a Verify command with ${label}`, () => {
    const lines = instructionLines(`## Task\nChange one line.\n\n## Verify\n${command}\n`);
    const fence = lines.indexOf('  ~~~text');
    assert.ok(fence >= 2, 'expected a two-space-indented opening fence after the instructions');
    assert.deepEqual(lines.slice(fence - 2, fence + 4), [
      '- After making changes, run the verification command below. The line between the fences is the whole command: run it',
      '  exactly as written, adding and removing nothing.',
      '  ~~~text',
      `  ${command}`,
      '  ~~~',
      REPORT_LINE,
    ]);
    assert.deepEqual(lines.filter((line) => line.includes(command)), [`  ${command}`]);
  });
}

for (const [label, verify] of [['missing', undefined], ['empty', '']]) {
  test(`codex-build uses the project verification fallback when Verify is ${label}`, () => {
    const lines = instructionLines('## Task\nChange one line.\n', verify);
    assert.doesNotMatch(lines.join('\n'), /^ *~{3,}/m);
    const fallback = '- After making changes, run verification: determine the command from the project.';
    const start = lines.indexOf(fallback);
    assert.notEqual(start, -1);
    assert.equal(lines[start + 1], REPORT_LINE);
  });
}
