/** Assembles launch bytes and worker inputs so admission can bind the same value the launcher uses (Plan_85 A2c0a). */
import { agentRole } from '../agents.mjs';
import { resolveRecoveryPolicy } from '../recovery-policy.mjs';
import { resolveSilencePolicy } from '../silence-policy.mjs';
import { resolveWatchdogArming } from '../silence-watchdog-arming.mjs';
import { unsafeForCmd } from './codex-cmd.mjs';
import { buildLaunchPayload } from './launch-payload.mjs';

const jsonText = (record) => `${JSON.stringify(record, null, 2)}\n`;

function snapshotFile(name, contents, atomicBytes = false) {
  // Node cannot freeze a non-empty Buffer. Keep its backing memory private and return fresh bytes.
  const bytes = Uint8Array.from(Buffer.from(contents, 'utf8'));
  return Object.freeze({
    name,
    get bytes() { return Buffer.from(bytes); },
    ...(atomicBytes ? { atomicBytes } : {}),
  });
}

function freezeDeep(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

export function buildLaunchSnapshot({
  opts, taskText, repoRoot, isGitRepo, runDir, advisorTask, arbiterInput, resumedFrom, resumeInputs, situationKind,
  isolationFlags, runEnv, recoveryBrake, platform, reviewScope: inputReviewScope, conventions,
}) {
  if (typeof platform !== 'string' || platform.length === 0) throw new TypeError('Launch snapshot requires a platform.');
  const {
    reviewScope, questions, taskMarkdown, schemaText, codexArgv, profile: payloadProfile, readPromptProtocol,
    resumedWorker, resumeBytes,
  } = buildLaunchPayload({
    opts: { ...opts, models: opts.models || runEnv.models },
    taskText, repoRoot, isGitRepo, runDir, advisorTask, arbiterInput, resumedFrom, resumeInputs, situationKind, isolationFlags,
    reviewScope: inputReviewScope, conventions,
  });

  const files = [];
  if (!resumedFrom) {
    if (reviewScope) {
      files.push(snapshotFile('scope.txt', `${reviewScope.label}\n${reviewScope.diffCommand}\n${reviewScope.files.join('\n')}\n`));
    }
    // The prompt and verdict consume the same questions in order, even for one-question scouts.
    if (opts.agent === 'codex-scout') files.push(snapshotFile('questions.json', jsonText(questions)));
    if (advisorTask) files.push(snapshotFile('advisor-task.json', jsonText(advisorTask)));
    if (arbiterInput) files.push(snapshotFile('arbiter-input.json', jsonText(arbiterInput.input), true));
    if (opts.agent === 'codex-build') files.push(snapshotFile('scope.txt', `${opts.scopePatterns.join('\n')}\n`));
  }

  // The recorded environment explains which host extensions were available in the run.
  files.push(snapshotFile('env.json', jsonText(runEnv)));
  if (resumedFrom) {
    for (const [name, contents] of Object.entries(resumeBytes.files)) files.push(snapshotFile(name, contents));
    files.push(snapshotFile('task.md', resumeBytes.taskMarkdown), snapshotFile('resume-note.md', resumeBytes.note));
  } else {
    files.push(snapshotFile('task.md', taskMarkdown), snapshotFile('schema.json', schemaText));
  }

  const profile = structuredClone(payloadProfile);
  const silencePolicy = resolveSilencePolicy(opts.agent, opts.phase);
  const workerOrder = {
    agent: opts.agent,
    slug: opts.slug,
    orderId: opts.orderId,
    repo: repoRoot,
    isGitRepo,
    phase: opts.phase,
    budgetMinutes: runEnv.budgets[agentRole(opts.agent)][opts.phase],
    silencePolicy,
    recoveryPolicy: {
      ...resolveRecoveryPolicy(opts.agent, opts.phase),
      brake: structuredClone(recoveryBrake),
      watchdog: resolveWatchdogArming({ silencePolicy, brake: recoveryBrake }),
    },
    scopeNew: structuredClone(opts.scopeNewPatterns),
    profile,
    readPromptProtocol,
    ...(resumedWorker ? { resume: resumedWorker.resume } : {}),
    args: codexArgv,
  };
  return freezeDeep({
    files: Object.freeze(files),
    codexArgv,
    profile,
    resumedWorker: resumedWorker && { ...resumedWorker, profile },
    unsafeArgument: platform === 'win32' ? unsafeForCmd(codexArgv) : undefined,
    workerOrder,
  });
}
