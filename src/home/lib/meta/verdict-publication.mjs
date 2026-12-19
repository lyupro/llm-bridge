/**
 * Prepares a run's verdict without writing anything and later publishes it in the order the verdict contract requires.
 * OW-098 D24 shares write-free verdict composition with accepted operator stops.
 */
import fs from 'node:fs';
import path from 'node:path';
import { writeRunJsonAtomic } from '../atomic-json.mjs';
import { parseJsonBytes, readJsonFileSync } from '../json-file.mjs';
import { orderDiagnosticMessage } from '../order-diagnostics.mjs';
import { requireHeldAttemptGate } from '../runner/attempt-gate.mjs';
import { RECORDED_STATUS, isRecordedStatus, recordedStatus, statusDispatch } from '../runner/recorded-statuses.mjs';
import { publishArbiterReport } from './arbiter-publication.mjs';
import { consecutiveEmptyResumes } from './empty-resumes.mjs';
import { splitRunChanges } from './environment.mjs';
import { withEssenceReference } from './essence-reference.mjs';
import { readEventsWithPassOutput } from './events.mjs';
import { readExecutionFact } from './execution-fact.mjs';
import { withLaunchRows } from './launch-rows.mjs';
import { changedPaths, readJson, readText, size } from './paths.mjs';
import { AGENTS, capacityReply, failReply, limitReply, unavailableReply, withProfileRow } from './reply.mjs';
import { hasReadOnlyReport, publishReadOnlyReport, sha256Of } from './report-publication.mjs';
import { withReportEvidence } from './report-reply.mjs';
import { writeStatus } from './run-state.mjs';
import { assessStop } from './stop-assessment.mjs';
import { resolveStatus } from './verdict.mjs';
import { webResearchBinding } from './web-research.mjs';

const replyRenderer = statusDispatch('reply renderer', {
  OK: (ctx, _meta, cfg) => cfg.reply(ctx),
  FAIL: failReply,
  LIMIT: limitReply,
  UNAVAILABLE: unavailableReply,
  CAPACITY: capacityReply,
});

function readRunnerVersion() {
  try {
    return readJsonFileSync(new URL('../../package.json', import.meta.url)).version;
  } catch (error) {
    // The installed manifest is at the home root, while the repository manifest is above src/home.
    if (error.code !== 'ENOENT') throw error;
    return readJsonFileSync(new URL('../../../../package.json', import.meta.url)).version;
  }
}

export const RUNNER_VERSION = readRunnerVersion();

function readAnswer(file) {
  let answerIsFile = false;
  try {
    // OW-143 only links to regular files. Keep this check separate from judging the answer.
    answerIsFile = fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() === true;
  } catch {
    // A failed directory entry check must not change the result of reading the answer.
  }
  try {
    const bytes = fs.readFileSync(file);
    return { bytes, result: parseJsonBytes(file, bytes), answerIsFile };
  } catch {
    return { result: null, answerIsFile: false };
  }
}

export async function prepareVerdict(runDir, agent, exitCode, { measureWriteRefusal, stopFields }) {
  const cfg = AGENTS[agent];
  if (!cfg) throw new Error(`unknown agent: ${agent} (expected one of ${Object.keys(AGENTS).join(', ')})`);

  const eventsPath = path.join(runDir, 'events.jsonl');
  const stderrPath = path.join(runDir, 'stderr.log');
  const resultPath = path.join(runDir, cfg.result);
  const eventsBytes = size(eventsPath);
  const stderrBytes = size(stderrPath);
  const { bytes, result, answerIsFile } = readAnswer(resultPath);
  const resultOk = Boolean(result) && cfg.filled(result);
  const exit = exitCode === undefined || exitCode === null ? null : Number(exitCode);
  const { events, passOutput } = readEventsWithPassOutput(runDir);
  const executionFact = readExecutionFact(runDir, events);
  const { web, ...commandsExecuted } = executionFact;
  const worker = readJson(path.join(runDir, 'worker.json'));
  const launched = readJson(path.join(runDir, 'status.json')) || {};

  const args = Array.isArray(worker?.args) ? worker.args : [];
  const argValue = (flag) => {
    const index = args.indexOf(flag);
    return index >= 0 && typeof args[index + 1] === 'string' ? args[index + 1] : null;
  };
  const verdict = resolveStatus({
    resultOk,
    exit,
    agent,
    result,
    runDir,
    events,
    execution: executionFact,
    stopFields,
  });
  let { writeRefusal } = verdict;
  // OW-092 D4: if the worker dies after publication, attach reads the first meta.json.
  if (agent === 'codex-build' && verdict.rule === 'build-scope-write-refused' &&
      writeRefusal !== null && typeof writeRefusal === 'object') {
    const measurement = await measureWriteRefusal({ writeRefusal, repoRoot: launched.repo });
    writeRefusal = { ...writeRefusal, measurement };
  }

  const before = readText(path.join(runDir, 'state-before.txt'));
  const after = readText(path.join(runDir, 'state-after.txt'));
  const leadingMeta = {
    agent,
    // D2: old runs have no phase fact; do not invent one from today's registry.
    phase: worker?.phase ?? launched.phase ?? null,
    // Plan_80 S2/E12: retain the ordered policy, never today's registry; older runs have none.
    silence_policy: worker?.silence_policy ?? null,
    // Plan_80 E15/O2b: retain the launch policy as diagnostics, never recompute it.
    recovery_policy: worker?.recovery_policy ?? null,
    // Plan_59 D4: the scope outcome is a field the orchestrator branches on, not a sentence in
    // the reply. Null when the result never said, so a missing answer is not read as "sufficient".
    ...(agent === 'codex-advisor'
      ? {
          sufficient: typeof result?.sufficient === 'boolean' ? result.sufficient : null,
          missing_paths: Array.isArray(result?.missing_paths) ? result.missing_paths : null,
        }
      : {}),
    // Plan_59 D6: which second opinion a build order named, so skipped advice is measurable.
    ...(agent === 'codex-build' ? { advice: launched.advice ?? null } : {}),
    runner_version: RUNNER_VERSION,
    project: path.basename(path.dirname(runDir)),
    run: path.basename(runDir),
    resumed_from: typeof launched.resumed_from === 'string' && launched.resumed_from.trim()
      ? launched.resumed_from : null,
  };
  const trailingMeta = {
    ...(agent === 'codex-build' ? { write_refusal: writeRefusal ?? null } : {}),
    // D22 prepares before the stop record is written. Plan_80 A4 retains the disk fallback.
    stop: (stopFields === undefined ? launched.stop : stopFields.stop) ?? null,
    // An OK earned by an earlier pass of the same task reads differently from an OK earned
    // here, and accounting must not blur the two: always present, so its absence in a reply
    // is never mistaken for "false".
    carried_from_earlier_run: Boolean(verdict.carried),
    // What the tooling around the run wrote into the tree while it worked. Kept out of the
    // verdict but never out of the record: this is the audit trail for every path a pattern
    // excused, so a real edit cannot hide behind one.
    environment_changes: splitRunChanges(
      runDir,
      changedPaths(before, after),
      { before, after },
    ).environment,
    result_ok: resultOk,
    events_bytes: eventsBytes,
    pass_output: passOutput,
    stderr_bytes: stderrBytes,
    tokens: events.tokens,
    tokens_reported: events.tokens !== null,
    usage: events.usage,
    // The ordered profile, straight from worker.json; null for runs made before it was recorded.
    // `model` stays for readers that already know it, and now answers for a run that pinned
    // nothing instead of going quiet: an absent -m used to be indistinguishable from a model
    // the operator had configured and never received (2026-08-26).
    profile: worker?.profile ?? null,
    model: worker?.profile?.model || argValue('-m'),
    sandbox: argValue('--sandbox') ?? (
      typeof worker?.resume?.sandbox_mode === 'string' && worker.resume.sandbox_mode.trim()
        ? worker.resume.sandbox_mode : null
    ),
    // Null for runs made before env.json existed: absence is not the same as "both off".
    env: readJson(path.join(runDir, 'env.json')),
    session_id: events.session_id,
    commands_executed: commandsExecuted,
    web_searches: {
      ...web, binding: webResearchBinding(readJson(path.join(runDir, 'questions.json')), web),
    },
  };

  // OW-142 D3 binds an OK verdict to the input it judged, even if the answer changes before publication.
  const answerSha256 = verdict.status === RECORDED_STATUS.OK && hasReadOnlyReport(agent, leadingMeta.phase)
    ? sha256Of(bytes) : undefined;
  return Object.freeze({
    runDir, agent, result, answerIsFile, exit, leadingMeta, trailingMeta,
    answerSha256,
    status: verdict.status, reason: verdict.reason, rule: verdict.rule,
    agentWrites: cfg.writes,
    turnFailed: events.turn_failed === true,
    outputLimit: events.transport_error?.output_limit === true,
  });
}

export function composeVerdict(prepared, reportMeta) {
  const { runDir, exit, leadingMeta, trailingMeta, status, reason, rule } = prepared;
  const meta = {
    ...leadingMeta,
    finished_at: new Date().toISOString(),
    exit,
    status,
    reason,
    reason_rule: rule,
    ...reportMeta,
    ...trailingMeta,
  };

  // Plan_80 A5: diagnostics follow the verdict and use the frozen stop observation.
  Object.assign(meta, assessStop({
    status, resultOk: meta.result_ok, agentWrites: prepared.agentWrites, threadId: meta.session_id,
    turnFailed: prepared.turnFailed, outputLimit: prepared.outputLimit,
    stop: meta.stop, silencePolicy: meta.silence_policy,
    recoveryPolicy: meta.recovery_policy, resumedFrom: meta.resumed_from,
    emptyResumes: consecutiveEmptyResumes({ runsRoot: path.dirname(runDir), run: path.basename(runDir) }),
  }));

  // OW-098 D9: an invented status throws here, before any verdict reaches disk.
  recordedStatus(status);
  return meta;
}

export function publishVerdict(prepared, { gate } = {}) {
  const { runDir, agent, result, answerIsFile } = prepared;
  // OW-098 D22 covers the report as well as both verdict records with one gate.
  if (gate !== undefined) requireHeldAttemptGate(runDir, gate);

  if (agent === 'codex-arbiter') {
    // OW-143 D2 preserves the original attestation on replay, including after transport cleanup.
    const closed = readJson(path.join(runDir, 'status.json'));
    if (closed?.state === 'finished') {
      const meta = readJson(path.join(runDir, 'meta.json'));
      if (meta?.agent === agent && isRecordedStatus(meta.status) && closed.status === meta.status &&
          closed.finished_at === meta.finished_at) {
        return { meta, reply: renderReply(runDir, agent, meta) };
      }
    }
  }

  let { status, reason, rule } = prepared;
  let reportMeta;
  // OW-097 D4 requires the verified report to exist before an OK meta can attest to its bytes.
  if (agent === 'codex-arbiter' && status === RECORDED_STATUS.OK) {
    const publication = publishArbiterReport({ runDir, result });
    if (publication.ok) {
      reportMeta = publication.reportMeta;
    } else {
      status = RECORDED_STATUS.FAIL;
      reason = publication.reason;
      rule = null;
    }
  } else if (status === RECORDED_STATUS.OK && hasReadOnlyReport(agent, prepared.leadingMeta.phase)) {
    const publication = publishReadOnlyReport({ runDir, agent, result });
    // OW-142 D2 keeps the structured answer authoritative when its companion report fails.
    reportMeta = publication.ok ? { report_sha256: publication.sha256 }
      : { report_unavailable: { stage: publication.stage, reason: publication.reason } };
    reportMeta.answer_sha256 = prepared.answerSha256;
  }

  const meta = composeVerdict({ ...prepared, status, reason, rule }, reportMeta);
  // OW-067 / Plan_81 D2: publish the whole verdict before closing status.json.
  writeRunJsonAtomic(path.join(runDir, 'meta.json'), meta);
  writeStatus(runDir, { state: 'finished', status, finished_at: meta.finished_at });

  // Use the judged answer. If the file changed, report essence checks the recorded digest.
  return { meta, reply: renderReplyFromAnswer(runDir, agent, meta, result, answerIsFile) };
}

/**
 * Re-renders a reply from recorded meta without re-judging the run (Plan_80 E17).
 * Used by the worker when publishing later than collect(); must stay free of writes.
 */
export function renderReply(runDir, agent, meta) {
  const cfg = AGENTS[agent];
  if (!cfg) throw new Error(`unknown agent: ${agent} (expected one of ${Object.keys(AGENTS).join(', ')})`);
  const { bytes, result, answerIsFile } = readAnswer(path.join(runDir, cfg.result));
  // Re-rendering checks the exact recorded bytes it parsed so the reference agrees with report essence.
  const canReferenceAnswer = answerIsFile &&
    (!Object.hasOwn(meta, 'answer_sha256') || sha256Of(bytes) === meta.answer_sha256);
  return renderReplyFromAnswer(runDir, agent, meta, result, canReferenceAnswer);
}

function renderReplyFromAnswer(runDir, agent, meta, result, canReferenceAnswer) {
  const cfg = AGENTS[agent];
  const resultPath = path.join(runDir, cfg.result);
  const status = meta.status;
  // OW-075 A5: a new status must never silently inherit FAIL's reply or next action.
  if (!isRecordedStatus(status)) {
    throw new Error(orderDiagnosticMessage('run-status-known', { status }));
  }

  const ctx = {
    runDir,
    agent,
    result,
    resultPath,
    carried: meta.carried_from_earlier_run,
    file: (name) => path.join(runDir, name),
  };
  const reply =
    withProfileRow(
      withLaunchRows(
        replyRenderer.get(status)(ctx, meta, cfg),
        runDir,
      ),
      meta,
    );

  const rows = withEssenceReference(reply, runDir, meta, canReferenceAnswer ? result : null);
  return withReportEvidence(rows.join('\n'), runDir, agent, meta);
}
