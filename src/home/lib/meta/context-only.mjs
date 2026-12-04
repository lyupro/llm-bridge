/**
 * Judges startup-context references and unread repository coordinates in scout responses.
 * Plan_60 D1: honest answers about handed context need no command, unlike the 2026-09-16
 * dead sandbox; a marker must never excuse invented addresses or an unsourced answer.
 */
import { QUESTION_KIND } from '../runner/question-kind.mjs';
import { scoutAnswerRuleGap as scoutReason } from './answer-rule-gap.mjs';
import { parseWebCitation } from './web-citation.mjs';

const questionId = (value) => String(value || '').trim().toUpperCase();

export function allStartupContext(questions) {
  return Array.isArray(questions) && questions.length > 0
    && questions.every((question) => question?.kind === QUESTION_KIND.STARTUP_CONTEXT);
}

export function contextOnlyGap({ questions, result, commandsExecuted }) {
  const answers = Array.isArray(result?.answers) ? result.answers : [];
  const byId = new Map();
  for (const answer of answers) {
    const id = questionId(answer?.question_id);
    if (id && !byId.has(id)) byId.set(id, answer);
  }
  const ordered = Array.isArray(questions) ? questions : [];
  const unsourced = ordered
    .filter((question) => question?.kind === QUESTION_KIND.STARTUP_CONTEXT)
    .filter((question) => {
      const answer = byId.get(questionId(question.id));
      return !Array.isArray(answer?.evidence)
        || !answer.evidence.some((item) => /^startup:\s*\S/.test(String(item ?? '')));
    })
    .map((question) => question.id);
  if (unsourced.length) {
    return scoutReason('scout-startup-reference', { questions: unsourced.join(', ') });
  }
  if (commandsExecuted !== 0) return null;
  const webIds = new Set(ordered.filter((question) => question?.kind === QUESTION_KIND.WEB_RESEARCH)
    .map((question) => questionId(question.id)).filter(Boolean));
  const references = answers.flatMap((answer) => {
    if (!Array.isArray(answer?.evidence)) return [];
    // OW-112 D1: a Markdown citation label can look like an unread repository coordinate.
    return webIds.has(questionId(answer.question_id))
      ? answer.evidence.filter((item) => !parseWebCitation(item)) : answer.evidence;
  });
  references.push(...(Array.isArray(result?.findings) ? result.findings : []).map((finding) => finding?.where));
  for (const reference of references) {
    const text = String(reference ?? '');
    if (text.startsWith('startup:')) continue;
    // OW-084 R1: a URL's port is not an unread repository line coordinate.
    try {
      const url = new URL(text);
      if (url.protocol === 'http:' || url.protocol === 'https:') continue;
    } catch { /* Non-URLs still pass through the existing coordinate guard. */ }
    const coordinate = text.match(/\S*\.[A-Za-z0-9]+:\d+/)?.[0];
    if (coordinate) {
      return scoutReason('scout-unread-coordinate', { coordinate: coordinate.slice(0, 60) });
    }
  }
  return null;
}
