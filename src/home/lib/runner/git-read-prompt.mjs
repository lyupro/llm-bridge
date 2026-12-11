/** Plan_85 D29 and D41 require protected git evidence and exact calls for the frozen review target. */
import { CLI_NAMES } from '../cli-names.mjs';
import { isGitCommitId } from '../git-commit-id.mjs';
import { GIT_READ_HISTORY_MAX } from './git-read-grant.mjs';

export const READ_PROMPT_PROTOCOL = 1;

const command = `${CLI_NAMES[0]} git-read`;
const boundCall = (operation) => `${command} ${operation} --binding <key>`;
const earlierKey = 'A key remembered from an earlier attempt is invalid.';
// Plan_85 D47 requires individual direct tool results for the review evidence.
const directToolRule = 'Run each mandatory git-read call through the direct `exec_command` tool, one call per invocation, never inside a script, a nested `exec`, or code mode.';

const unavailable = {
  advisor: 'In advise, record it in `assumptions` or `open_questions`. In scope, record it in `taken_on_trust` and explain the gap in the report.',
  arbiter: 'Record it in `checks` with `verified: false`.',
  scout: 'Record it in `unknowns`.',
  review: 'Without the patch or any other required evidence, report that the review is incomplete and include `git-evidence-unavailable`.',
};

export function gitReadRules(role, scopeOrNull) {
  if (!Object.hasOwn(unavailable, role)) throw new TypeError(`Unknown git-read prompt role: ${role}`);
  const rules = [
    `- Use only \`${command} <operation> --binding <key> [operands]\` for git evidence, and only if this attempt supplies a key.`,
    '- Run the installed command directly. Never use bare `git`, another shell form, a pipe, or a copy of the package.',
    `- The show form is \`${boundCall('show')} --commit <full-object-id>\`. The log form is \`${boundCall('log')} --count <positive-decimal-integer>\`. When used, \`--paths <literal repository-relative paths>\` goes last. Pass paths as separate literal arguments.`,
    `- If the key is missing or a call is refused, report \`git-evidence-unavailable\` with the operation, reason, and affected conclusion. ${unavailable[role]}`,
  ];
  if (role === 'advisor' || role === 'arbiter') {
    rules.push(`- Use only \`log --count\` (at most ${GIT_READ_HISTORY_MAX}) and \`show --commit\` for history within the listed paths.`);
  }
  if (role === 'review' && scopeOrNull !== null) {
    rules.push(`- If this attempt supplies a key: ${directToolRule}`,
      '- When this attempt supplies a key, run every mandatory call below for the frozen target without `--paths`:',
      ...scopeOrNull.diffCommand.split('\n').map((call) => `  - \`${call}\``));
  }
  return rules.join('\n');
}

export function reviewGitReadCommands({ kind, commit }) {
  switch (kind) {
    case 'uncommitted': return [boundCall('status'), boundCall('diff-head')].join('\n');
    case 'base': return boundCall('diff-base');
    case 'commit':
      if (!isGitCommitId(commit)) throw new TypeError('Commit review requires a pinned full object ID.');
      return `${boundCall('show')} --commit ${commit}`;
    default: throw new TypeError(`Unknown git-read review target: ${kind}`);
  }
}

export function gitReadAttemptNotice(role, token) {
  const notice = token
    ? `The git-read key for this attempt is ${token}. Use it only as \`--binding <key>\`. It is valid only for this attempt. Do not write it into files or reports.`
    : 'No git-read key was supplied for this attempt. Make no git calls, including bare git. Report git-evidence-unavailable where git evidence was needed.';
  // Plan_85 D47: a resumed review receives this notice without the full rules.
  const direct = role === 'review' && token ? ` ${directToolRule}` : '';
  return `\n\n${notice} ${earlierKey}${direct}\n`;
}
