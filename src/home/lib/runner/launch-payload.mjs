/** Computes what one launch hands Codex without writing run artifacts or creating a run folder. */
import { AGENTS } from '../agents.mjs';
import { CONFIG_PATH } from '../run-config.mjs';
import { adviseSection, decisionLedgerSection } from './advise-carry.mjs';
import { arbiterInputSection } from './arbiter-launch.mjs';
import { codexArgs, runProfile } from './codex-args.mjs';
import { READ_PROMPT_PROTOCOL } from './git-read-prompt.mjs';
import { INSTRUCTIONS } from './prompts.mjs';
import { questionsFromTexts, questionListLines } from './question-kind.mjs';
import { resumeLaunchBytes, resumeWorkerFields } from './resume-launch.mjs';
import { schemaFor } from './schemas.mjs';

export function missingReviewUpstreamRefusal(agent, reviewUpstream) {
  if (agent !== 'codex-review' || reviewUpstream !== undefined) return null;
  return `FAIL — ${CONFIG_PATH}: key “reviewUpstream” is required for codex-review. ` +
    'The seed only reaches new installations. Set it to an https URL, for example https://chatgpt.com/backend-api/codex.\n' +
    'Run was not started; quota was not spent';
}

export function buildLaunchPayload({
  opts, taskText, repoRoot, isGitRepo, runDir, advisorTask, arbiterInput, resumedFrom, resumeInputs, situationKind, isolationFlags,
  reviewScope, conventions,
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
      readPromptProtocol: resumeInputs.read_prompt_protocol,
      resumedWorker,
      resumeBytes,
    };
  }

  if (isolationFlags === undefined) throw new TypeError('Fresh launch payload requires isolation flags.');
  if (reviewScope === undefined) throw new TypeError('Fresh launch payload requires a review scope or null.');
  if (typeof conventions !== 'string') throw new TypeError('Fresh launch payload requires rendered conventions.');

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
  const profile = runProfile(launchOpts);
  // Plan_85 / OW-074 C3b: one resolved profile feeds argv and worker.json, so they cannot disagree.
  return {
    reviewScope,
    questions,
    taskMarkdown: `${sections.join('\n\n')}\n`,
    schemaText: `${JSON.stringify(schemaFor(opts.agent, opts.phase), null, 2)}\n`,
    profile,
    readPromptProtocol: AGENTS[opts.agent].writes === false ? READ_PROMPT_PROTOCOL : null,
    codexArgv: codexArgs(launchOpts, runDir, isGitRepo, profile, isolationFlags),
  };
}
