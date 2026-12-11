/** Guards the Plan_85 D29/D41 prompt contract without enabling key delivery. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { AGENTS } from '../../src/home/lib/agents.mjs';
import { CLI_NAMES } from '../../src/home/lib/cli-names.mjs';
import {
  gitReadAttemptNotice, gitReadRules, READ_PROMPT_PROTOCOL, reviewGitReadCommands,
} from '../../src/home/lib/runner/git-read-prompt.mjs';
import { INSTRUCTIONS } from '../../src/home/lib/runner/prompts.mjs';

const command = `${CLI_NAMES[0]} git-read`;
const bareGit = /\bgit\s+(?:log|show|diff|status)\b/;
const directToolRule = 'Run each mandatory git-read call through the direct `exec_command` tool, one call per invocation, never inside a script, a nested `exec`, or code mode.';
const reviewScope = {
  label: 'uncommitted changes', files: [],
  diffCommand: `${command} status --binding <key>\n${command} diff-head --binding <key>`,
};

test('every read-only role has the protected evidence rules and its reporting field', () => {
  assert.equal(READ_PROMPT_PROTOCOL, 1);
  const reporting = { advisor: 'open_questions', arbiter: 'checks', scout: 'unknowns', review: 'the review is incomplete' };
  for (const [agent, { role, writes }] of Object.entries(AGENTS)) {
    if (writes) continue;
    const scope = role === 'review' ? reviewScope : null;
    const rules = gitReadRules(role, scope);
    const prompt = INSTRUCTIONS[agent]({ phase: 'advise' }, scope);
    assert.ok(prompt.includes(rules), agent);
    assert.doesNotMatch(prompt, bareGit, agent);
    assert.ok(rules.startsWith('- '));
    assert.deepEqual(rules.split('\n').filter((rule) => rule.includes('`exec_command`')),
      role === 'review' ? [`- If this attempt supplies a key: ${directToolRule}`] : [], agent);
    for (const phrase of [
      `${command} <operation> --binding <key> [operands]`, 'only if this attempt supplies a key',
      'Never use bare `git`, another shell form, a pipe, or a copy of the package',
      `${command} show --binding <key> --commit <full-object-id>`,
      `${command} log --binding <key> --count <positive-decimal-integer>`,
      '`--paths <literal repository-relative paths>` goes last', 'key is missing or a call is refused',
      '`git-evidence-unavailable` with the operation, reason, and affected conclusion', reporting[role],
    ]) assert.ok(rules.includes(phrase), `${agent}: ${phrase}`);
  }
});

test('each frozen review target yields its exact mandatory calls', () => {
  const sha1 = 'a'.repeat(40);
  const sha256 = 'b'.repeat(64);
  assert.equal(reviewGitReadCommands({ kind: 'uncommitted' }), reviewScope.diffCommand);
  assert.equal(reviewGitReadCommands({ kind: 'base' }), `${command} diff-base --binding <key>`);
  for (const commit of [sha1, sha256]) {
    assert.equal(reviewGitReadCommands({ kind: 'commit', commit }), `${command} show --binding <key> --commit ${commit}`);
  }
  assert.throws(() => reviewGitReadCommands({ kind: 'commit', commit: 'abc123' }), /pinned full object ID/);
});

test('the attempt notice delivers only the current key or explicitly forbids all git calls', () => {
  const token = 'fixture-git-read-key';
  const delivered = gitReadAttemptNotice('scout', token);
  const withheld = gitReadAttemptNotice('scout', null);
  assert.ok(delivered.includes(`for this attempt is ${token}`));
  assert.match(delivered, /Use it only as `--binding <key>`/);
  assert.match(delivered, /valid only for this attempt/);
  assert.match(delivered, /Do not write it into files or reports/);
  assert.match(withheld, /No git-read key was supplied for this attempt\. Make no git calls, including bare git/);
  assert.match(withheld, /Report git-evidence-unavailable where git evidence was needed/);
  for (const notice of [delivered, withheld]) {
    assert.match(notice, /A key remembered from an earlier attempt is invalid/);
  }
  assert.equal(delivered, `\n\nThe git-read key for this attempt is ${token}. Use it only as \`--binding <key>\`. It is valid only for this attempt. Do not write it into files or reports. A key remembered from an earlier attempt is invalid.\n`);
  assert.equal(withheld, '\n\nNo git-read key was supplied for this attempt. Make no git calls, including bare git. Report git-evidence-unavailable where git evidence was needed. A key remembered from an earlier attempt is invalid.\n');
  for (const { role } of Object.values(AGENTS)) {
    assert.equal(gitReadAttemptNotice(role, null), withheld, role);
    assert.equal(gitReadAttemptNotice(role, token),
      role === 'review' ? `${delivered.trimEnd()} ${directToolRule}\n` : delivered, role);
  }
});

test('the prompt module derives the executable name from the CLI registry', () => {
  const source = readFileSync(new URL('../../src/home/lib/runner/git-read-prompt.mjs', import.meta.url), 'utf8');
  assert.ok(source.includes('CLI_NAMES[0]'));
  assert.ok(!source.includes(CLI_NAMES[0]));
});
