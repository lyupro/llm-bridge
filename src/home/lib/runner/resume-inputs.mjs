/**
 * Reads and validates a named run's frozen inputs so a resume replays them instead of
 * regenerating them from current files or configuration (Plan_80 E13/O3).
 */
import fs from 'node:fs';
import path from 'node:path';
import { AGENTS } from '../agents.mjs';
import { isGitCommitId } from '../git-commit-id.mjs';
import { parseJsonText, readJsonFileSync } from '../json-file.mjs';
import { readEvents } from '../meta/events.mjs';
import { READ_PROMPT_PROTOCOL } from './git-read-prompt.mjs';
import { normalizeRepoPath } from './project-dir.mjs';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value) => typeof value === 'string' && value.trim().length > 0;

export function readResumeInputs(runDir) {
  let status;
  try {
    status = readJsonFileSync(path.join(runDir, 'status.json'));
  } catch {
    return { ok: false, reasons: ['status-unreadable'] };
  }

  const reasons = [];
  if (['agent', 'order_id', 'phase', 'repo', 'task_hash'].some((key) => !nonEmpty(status?.[key]))) {
    reasons.push('status-incomplete');
  }

  const isReadOnly = typeof status?.agent === 'string' && AGENTS[status.agent]?.writes === false;
  let profile;
  let readPromptProtocol;
  try {
    const worker = readJsonFileSync(path.join(runDir, 'worker.json'));
    profile = worker?.profile;
    // OW-073: frozen replay (resume and automatic recovery) must not mix a task from
    // one repository with a worker order for another.
    if (nonEmpty(worker?.repo) && nonEmpty(status?.repo) &&
        normalizeRepoPath(worker.repo) !== normalizeRepoPath(status.repo)) reasons.push('repo-mismatch');
    if (!isObject(profile)) reasons.push('profile-missing');
    // Plan_85 D29: replay must keep the original prompt's protocol or an old task can ask for bare git.
    readPromptProtocol = worker?.read_prompt_protocol;
    if (isReadOnly && (!Number.isInteger(readPromptProtocol) || readPromptProtocol <= 0 ||
        readPromptProtocol !== READ_PROMPT_PROTOCOL)) {
      // A reason is a code: the refusal text around it already names retry: as the way out.
      reasons.push('prompt-predates-git-read');
    }
  } catch {
    reasons.push('worker-order-unreadable');
  }

  const thread_id = readEvents(runDir).session_id;
  if (!nonEmpty(thread_id)) reasons.push('thread-unavailable');
  let meta;
  try {
    meta = readJsonFileSync(path.join(runDir, 'meta.json'));
  } catch {
    // Plan_80 E13/O3: metadata is optional; only a recorded thread disagreement refuses replay.
  }
  if (nonEmpty(meta?.session_id) && meta.session_id !== thread_id) reasons.push('thread-mismatch');

  const originalTask = fs.existsSync(path.join(runDir, 'task-original.md')) ? 'task-original.md' : 'task.md';
  const artifacts = [
    { name: originalTask, destination: 'task-original.md' },
    { name: 'schema.json', json: true },
  ];
  if (status?.agent === 'codex-scout') artifacts.push({ name: 'questions.json', json: true, shape: Array.isArray });
  if (status?.agent === 'codex-advisor' && ['scope', 'advise'].includes(status.phase)) {
    artifacts.push({ name: 'advisor-task.json', json: true, shape: isObject });
  }
  const isArbiter = status?.agent === 'codex-arbiter';
  if (isArbiter) {
    // OW-097 D4: replay is tied to the evidence and revision frozen by the parent.
    artifacts.push({ name: 'arbiter-input.json', json: true, shape: isObject });
    const revision = status.source_revision;
    if (!Object.hasOwn(status, 'source_revision')) reasons.push('source-revision-missing');
    else if (revision !== null && !isGitCommitId(revision)) {
      reasons.push('source-revision-malformed');
    }
  }
  if (status?.agent === 'codex-review') artifacts.push({ name: 'scope.txt' });

  const files = {};
  for (const { name, destination = name, json, shape } of artifacts) {
    const file = path.join(runDir, name);
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      reasons.push(`artifact-missing:${name}`);
      continue;
    }
    if (json) {
      try {
        const value = parseJsonText(file, raw);
        if (shape && !shape(value)) throw new Error('Invalid artifact shape');
      } catch {
        reasons.push(`artifact-malformed:${name}`);
        continue;
      }
    }
    files[destination] = raw;
  }

  if (reasons.length) return { ok: false, reasons };
  return {
    ok: true,
    inputs: {
      agent: status.agent,
      phase: status.phase,
      slug: status.slug,
      order_id: status.order_id,
      repo: status.repo,
      task_hash: status.task_hash,
      task_hash_scheme: status.task_hash_scheme,
      ...(isArbiter ? { source_revision: status.source_revision } : {}),
      ...(isReadOnly ? { read_prompt_protocol: readPromptProtocol } : {}),
      continued_from: status.continued_from ?? null,
      profile,
      thread_id,
      files,
    },
  };
}
