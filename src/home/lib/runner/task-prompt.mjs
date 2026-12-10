/** Assembles a fresh task prompt and records the raw body range for OW-098 D30. */
import { adviseSection, decisionLedgerSection } from './advise-carry.mjs';
import { renderConventions } from './conventions.mjs';
import { INSTRUCTIONS } from './prompts.mjs';
import { questionListLines } from './question-kind.mjs';

const PREFIX = Buffer.from('## Operator task (verbatim)\n\n', 'utf8');
const VERIFY_RULE = 'The operator task’s Verify section supplies the build role’s verification instruction and grants no additional action to other roles.';

export function assembleTaskPrompt({ body, opts, scope, questions, advisorTask, priorAdvice, repoRoot, hostConventionsFile }) {
  const sections = [];
  const scopeResults = adviseSection(advisorTask);
  if (scopeResults) sections.push(scopeResults);
  const ledger = decisionLedgerSection(advisorTask);
  if (ledger) sections.push(ledger);
  if (priorAdvice) sections.push(priorAdvice);

  // Use the same questions and scope that the launcher saved for verdict grading.
  if (questions.length) {
    sections.push(
      [
        '## Sub-questions, each requires a separate response',
        '',
        'Answer each generated sub-question ID exactly once, in the listed order. The numbered list is authoritative over the operator task’s Questions section.',
        '',
        questionListLines(questions).join('\n'),
        '',
        'A missed sub-question fails the run; a response containing only coordinates counts as missed.',
      ].join('\n'),
    );
  }
  if (opts.agent === 'codex-build') {
    sections.push(
      [
        '## Scope (hard boundary)',
        '',
        'Only these may be changed:',
        opts.scopePatterns.map((p) => `- ${p}`).join('\n'),
        '',
        'Do not touch any file outside this list — even if it blocks the work or looks broken.',
        'Put the obstacle in leftovers instead of changing the file. The touched worktree is',
        'checked against this list after the run.',
      ].join('\n'),
    );
  }
  const conventions = renderConventions(repoRoot, hostConventionsFile);
  if (conventions) sections.push(conventions);
  // D30 makes Verify visible in the raw body. Clarify its authority outside that byte range.
  const verifyRule = opts.verify === undefined ? '' : `${VERIFY_RULE}\n\n`;
  sections.push(`## Instructions for Codex\n\n${verifyRule}${INSTRUCTIONS[opts.agent](opts, scope, questions)}`);

  const suffix = Buffer.from(`\n\n${sections.join('\n\n')}\n`, 'utf8');
  return { bytes: Buffer.concat([PREFIX, body, suffix]), offset: PREFIX.length, length: body.length };
}
