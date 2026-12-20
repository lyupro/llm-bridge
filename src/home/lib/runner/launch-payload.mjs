/** Computes what one launch hands Codex without writing run artifacts or creating a run folder. */
import { adviseSection, decisionLedgerSection } from './advise-carry.mjs';
import { arbiterInputSection } from './arbiter-launch.mjs';
import { codexArgs } from './codex-args.mjs';
import { INSTRUCTIONS } from './prompts.mjs';
import { questionsFromTexts, questionListLines } from './question-kind.mjs';
import { resumeLaunchBytes, resumeWorkerFields } from './resume-launch.mjs';
import { schemaFor } from './schemas.mjs';

export function buildLaunchPayload({
  opts, taskText, repoRoot, isGitRepo, runDir, advisorTask, arbiterInput, resumedFrom, resumeInputs, situationKind, isolationFlags,
  reviewScope, conventions, profile,
}) {
  // Plan_80 E13: resume artifacts come only from the named pass, never today's repository.
  if (resumedFrom) {
    const resumedWorker = resumeWorkerFields({ inputs: resumeInputs, runDir, resumedFrom, isolationFlags });
    const resumeBytes = resumeLaunchBytes({ inputs: resumeInputs, situationKind, note: taskText });
    return {
      reviewScope: null,
      questions: null,
      taskMarkdown: resumeBytes.taskMarkdown,
      schemaText: resumeBytes.schemaText,
      codexArgv: resumedWorker.args,
      profile: resumedWorker.profile,
      resumedWorker,
      resumeBytes,
    };
  }

  if (isolationFlags === undefined) throw new TypeError('Fresh launch payload requires isolation flags.');
  if (reviewScope === undefined) throw new TypeError('Fresh launch payload requires a review scope or null.');
  if (typeof conventions !== 'string') throw new TypeError('Fresh launch payload requires rendered conventions.');
  if (profile == null) throw new TypeError('Fresh launch payload requires a resolved profile.');

  const questions = opts.agent === 'codex-scout' ? questionsFromTexts(opts.questions) : [];
  // The extra sections carry the two things prose could not enforce: what has to be answered,
  // and what may be edited. Both also go to disk as questions.json / scope.txt, so the verdict
  // is computed from the same list Codex was handed, not from a second reading of the wording.
  const sections = [`## Operator task (verbatim)\n\n${taskText}`];
  const scopeResults = adviseSection(advisorTask);
  if (scopeResults) sections.push(scopeResults);
  const ledger = decisionLedgerSection(advisorTask);
  if (ledger) sections.push(ledger);
  const priorAdvice = arbiterInput && arbiterInputSection(arbiterInput.input);
  if (priorAdvice) sections.push(priorAdvice);
  if (questions.length) {
    sections.push(
      [
        '## Sub-questions, each requires a separate response',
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
  if (conventions) sections.push(conventions);
  sections.push(`## Instructions for Codex\n\n${INSTRUCTIONS[opts.agent](opts, reviewScope, questions)}`);

  const launchOpts = { ...opts, repo: repoRoot };
  // OW-074 D3: use the caller's resolved profile for both argv and the worker record.
  return {
    reviewScope,
    questions,
    taskMarkdown: `${sections.join('\n\n')}\n`,
    schemaText: `${JSON.stringify(schemaFor(opts.agent, opts.phase), null, 2)}\n`,
    profile,
    codexArgv: codexArgs(launchOpts, runDir, isGitRepo, profile, isolationFlags),
  };
}
