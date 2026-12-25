#!/usr/bin/env node
/**
 * Runs one delegated Codex job end to end:
 *   node run-codex.mjs --agent <codex-scout|codex-build|codex-review> [options] < task.txt
 *   llm-bridge run --agent <codex-scout|codex-build|codex-review> [options] --task-file task.txt
 *
 * Options:
 *   --agent     codex-scout | codex-build | codex-review   (required)
 *   --phase     declared phase name (optional only for a role with just the default phase)
 *   --repo      repository path (default: current directory)
 *   --slug      short run name used in the run folder (default: agent suffix)
 *   --effort    reasoning effort, passed to Codex as given (default: medium)
 *   --verify    verification command, codex-build only (e.g. "npm test")
 *   --scope     comma-separated globs the run may edit, codex-build only (required there)
 *   --changeset uncommitted | base:<branch> | commit:<sha>, codex-review only
 *   --continue  acknowledge that this repo+slug already has runs (required if it does)
 *
 * The operator's task text arrives verbatim only through --task-file.
 *
 * Why this is a script and not a list of steps inside an agent prompt: a prompt can be
 * silently not followed, and twice it wasn't — one dispatcher reviewed the diff itself
 * after Codex disappointed it, another announced a background run that never existed.
 * Here the caller still blocks until a verdict exists on disk, the status is computed from
 * artifacts by write-meta.mjs, and the reply is printed by code. "Started in the
 * background, will report later" and "I analyzed it myself instead" are unreachable.
 *
 * This file is two programs. A plain call is the LAUNCHER: it does every preparation and
 * every refusal that costs no quota, then spawns the WORKER — this same file called as
 * `--worker <runDir>`, detached, with no stdio — prints `RUN=<folder>` immediately and waits
 * for the worker's reply.txt, which it prints verbatim. The worker runs Codex, snapshots the
 * tree and writes the verdict.
 *
 * The split exists because the caller dies long before a 20-25 minute run does. Run
 * `2026-07-31_114736_*` has no events.jsonl at all while 11+ files were written into the tree: the
 * dispatcher's Bash call hit its two-minute timeout, node was killed, spawnSync's buffered
 * output died with it — and Codex kept going, unwatched and unrecorded. Killing that orphan
 * is not the fix either: its edits were the work, and later runs finished on top of them. So
 * the process the caller can kill is now the launcher, and the worker it leaves behind closes
 * the run with artifacts whether anyone is still listening or not.
 *
 * The work itself lives in runner/, one concern per module and the imports pointing one way:
 * run-context.mjs holds the run in progress and answers for it, run-env.mjs decides what
 * environment a run gets, args.mjs reads and refuses the command line, schemas.mjs and
 * prompts.mjs are what each agent is asked for and told, git-state.mjs reads the repository,
 * codex-cmd.mjs invokes the Codex CLI, and launcher.mjs / worker.mjs are the two halves
 * above. This file owns the command line, the fork between them and their shared crash
 * boundary; importers name it and nothing below it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFailure, noRecountLine, renderReply, exitCodeFor, readJson } from './write-meta.mjs';
import { setWorkerDir, getRun, emitReply, emitDiagnostic, replyProvenFor, REPLY_OUTCOME } from './runner/run-context.mjs';
import { readRunAttemptId, RUN_ID_SOURCE } from './meta/run-attempt-id.mjs';
import { readSettlementClose } from './meta/run-settlement-close.mjs';
import { END_CAUSE, RECOVERY_DISPOSITION } from './meta/run-settlement.mjs';
import { RUNNER_CRASH_NOTE_FILE, RUNNER_CRASH_NOTE_VERSION, RUNNER_CRASH_PHASE, runnerCrashNoteBytes } from './meta/runner-crash-note.mjs';
import { publishRunBytesOnce } from './publish-once.mjs';
import { sealProcessStartListing } from './process-start-listing.mjs';
import { launcher } from './runner/launcher.mjs';
import { worker } from './runner/worker.mjs';
import { decideAttemptMarker, recordOwnedCrashClose } from './runner/run-attempt-close.mjs';
import { publishMarkedCrash } from './runner/crash-authority.mjs';
import { RunnerUsageError, withActionRow } from './runner/args.mjs';
import { EXIT } from './runner/exit-codes.mjs';

export { parseArgs } from './runner/args.mjs';
export { runsPrefixInside, worktreeSnapshot } from './runner/git-state.mjs';

// `--worker <runDir>` and nothing else: the worker takes its whole order from worker.json in
// that folder, so a half-parsed command line cannot make the two halves disagree about which
// run they are working on.
/**
 * Only a direct call is a run. Imported — which is how the tests reach parseArgs(),
 * runsPrefixInside() and worktreeSnapshot() — this file must do nothing at all: no argument
 * parsing, no stdin, no spawn, not even a global crash handler that would swallow someone
 * else's exception. Same guard run-config.mjs and write-meta.mjs already use.
 */
const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

function readCrashReplyFromClose(runDir) {
  let close;
  try {
    close = readSettlementClose(runDir);
  } catch {
    return { kind: 'unreadable' };
  }
  if (close.kind !== 'present') return close;

  try {
    const { runId, source } = readRunAttemptId({ runDir });
    if (source !== RUN_ID_SOURCE.RECORDED) return { kind: 'unrecorded-run-id' };
    if (runId !== close.value.runId) return { kind: 'foreign-run-id' };
  } catch {
    return { kind: 'unrecorded-run-id' };
  }
  if (close.value.reply === null) return { kind: 'null-reply' };
  return close;
}

function crashLogFor(runDir) {
  return (text) => fs.appendFileSync(path.join(runDir, 'stderr.log'), `\n${text}\n`);
}

function logCrashBestEffort(runDir, text) {
  try {
    crashLogFor(runDir)(text);
  } catch {
    // D22 diagnostics cannot interfere with releasing authority and exiting.
  }
}

// Plan_80 E17, A14/A15: a recorded verdict must never be overwritten by a later runner
// crash, or its stop assessment and ready resume grant would be lost. Before a verdict
// exists, a crash still needs a FAIL backed by meta.json. Before the run folder exists
// there is nowhere to write, so the reply says so.
//
// OW-098 D21: a proven reply is final because the caller may already have received it.
// The write-once crash note also records recovery of frozen close text or publication failure.
//
// One handler, here, for both halves: it has to catch a crash whichever branch below is
// running, and a second registration inside launcher.mjs or worker.mjs would be a second
// answer to the same question.
export function installRunnerCrashBoundary(repliesToFile, readMarker = decideAttemptMarker) {
  const publishCrash = (err, currentRun, currentAgent, gate) => {
    const appendCrashLog = crashLogFor(currentRun);
    const replyWithVerdict = (meta) => {
      const error = String(err.message).replace(/\s+/g, ' ').slice(0, 150);
      const publishCrashNote = (phase) => {
        try {
          publishRunBytesOnce(path.join(currentRun, RUNNER_CRASH_NOTE_FILE), runnerCrashNoteBytes({
            version: RUNNER_CRASH_NOTE_VERSION, phase, error, log: 'stderr.log',
          }));
        } catch {
          // OW-098 D21: diagnostic publication is best effort, including conflicts with a prior note.
        }
      };
      if (replyProvenFor(currentRun)) {
        publishCrashNote(RUNNER_CRASH_PHASE.AFTER_REPLY);
        return exitCodeFor(meta.status);
      }

      const close = readCrashReplyFromClose(currentRun);
      if (close.kind === 'present') {
        const { outcome } = emitReply(close.value.reply);
        if (outcome === REPLY_OUTCOME.PUBLISHED || outcome === REPLY_OUTCOME.EXISTING) {
          publishCrashNote(RUNNER_CRASH_PHASE.BEFORE_REPLY);
        } else if (outcome === REPLY_OUTCOME.FAILED) {
          publishCrashNote(RUNNER_CRASH_PHASE.REPLY_NOT_PUBLISHED);
        }
        return exitCodeFor(meta.status);
      }
      if (close.kind !== 'absent') {
        try {
          appendCrashLog(`settlement close record unusable: ${close.kind}`);
        } catch {
          // OW-098 D21: a failed diagnostic must still allow the E17 reply.
        }
      }

      let reply;
      try {
        reply = renderReply(currentRun, currentAgent, meta);
      } catch {
        reply = `${meta.status} — ${typeof meta.reason === 'string'
          ? meta.reason : 'verdict recorded in meta.json'}`;
      }
      const { outcome } = emitReply([
        reply,
        `Runner crashed after the verdict was recorded: ${error}`,
        `Log: llm-bridge read ${currentRun}`,
      ].join('\n'));
      if (outcome === REPLY_OUTCOME.FAILED) publishCrashNote(RUNNER_CRASH_PHASE.REPLY_NOT_PUBLISHED);
      return exitCodeFor(meta.status);
    };
    if (currentRun) {
      try {
        appendCrashLog(`run-codex crash: ${err.stack}`);
        const meta = readJson(path.join(currentRun, 'meta.json'));
        if (typeof meta?.status === 'string') {
          return replyWithVerdict(meta);
        }
        const { meta: failureMeta, reply } = writeFailure(currentRun, currentAgent, `Codex runner crashed: ${err.message}`, {
          action: 'fail-no-result', extraLines: [`Log: llm-bridge read ${currentRun}`, noRecountLine(currentRun)],
        });
        recordOwnedCrashClose(currentRun, {
          reply, repliesToFile, gate,
          observations: {
            finishedAt: failureMeta.finished_at, endCause: END_CAUSE.infrastructure_failure,
            recoveryDecision: { disposition: RECOVERY_DISPOSITION.not_applicable, childRunId: null, reason: null },
          },
        });
        emitReply(reply);
        return EXIT.FAIL;
      } catch (recordError) {
        // OW-067, Plan_81 D2: status publication can fail after meta.json is on disk.
        const meta = readJson(path.join(currentRun, 'meta.json'));
        if (typeof meta?.status === 'string') return replyWithVerdict(meta);
        const diagnostic = withActionRow(`FAIL — Codex runner crashed in run folder ${currentRun}; `
          + `failure could not be recorded: ${
            String(recordError.message).replace(/\s+/g, ' ').slice(0, 150)
          }`, 'runner-fault') + `\n${noRecountLine(currentRun)}`;
        try {
          appendCrashLog(diagnostic);
        } catch {
          // OW-067, Plan_81: best effort only; no verdict means no worker reply.txt.
        }
        emitDiagnostic(diagnostic);
        return EXIT.FAIL;
      }
    }
    emitReply(
      withActionRow([
        `FAIL — Codex runner crashed before creating the run folder: ${
          String(err.message).replace(/\s+/g, ' ').slice(0, 150)
        }`,
        'No artifacts; nothing to inspect',
      ].join('\n'), 'runner-fault'),
    );
    return EXIT.FAIL;
  };

  let markedCrashRun = null;
  process.on('uncaughtException', (err) => {
    // D22: only the first marked crash may acquire authority or publish terminal records.
    if (markedCrashRun !== null) {
      logCrashBestEffort(markedCrashRun, `run-codex crash while handling a crash: ${err.stack}`);
      return;
    }
    const { dir, agent } = getRun();
    if (!dir) {
      process.exit(publishCrash(err, dir, agent));
      return;
    }
    const diagnose = (reason) => {
      const line = `run-codex: crash terminal authority denied: ${reason}`;
      try {
        process.stderr.write(`${line}\n`);
      } catch {
        // A closed diagnostic stream must not block the crash exit.
      }
      logCrashBestEffort(dir, line);
    };
    let marker;
    try {
      marker = readMarker(dir).marker;
    } catch (markerError) {
      // OW-098 7.4g5e: a thrown marker check cannot prove the legacy path is safe.
      markedCrashRun = dir;
      diagnose('marker-integrity');
      try {
        logCrashBestEffort(dir, `run-codex crash marker check: ${markerError?.stack ?? markerError}`);
      } catch {
        // Inspecting the thrown value is also best effort.
      }
      process.exit(EXIT.FAIL);
      return;
    }
    if (marker === 'absent') {
      process.exit(publishCrash(err, dir, agent));
      return;
    }
    markedCrashRun = dir;
    void publishMarkedCrash(dir, (gate) => publishCrash(err, dir, agent, gate), diagnose)
      .then((exitCode) => process.exit(exitCode));
  });
}

const workerDirFrom = (argv) => argv[0] === '--worker' ? argv[1] : null;

/**
 * The package command and the historical file entry both cross this boundary. Keeping argv
 * explicit prevents the public command from reconstructing or normalizing runner flags, while
 * the worker sentinel remains private to the direct file invocation spawned by launcher.mjs.
 */
export async function runCodex(argv) {
  const workerDir = workerDirFrom(argv);
  setWorkerDir(workerDir);
  try {
    if (workerDir) {
      // OW-149 D2 gives the detached worker no default process-table budget.
      sealProcessStartListing();
      return worker(workerDir);
    }
    return await launcher(argv);
  } catch (err) {
    if (err instanceof RunnerUsageError) return err.exitCode;
    throw err;
  }
}

/**
 * Both public entry forms must terminate through the runner's FAIL reply. The 2026-08-15
 * package-command incident let launcher rejections escape to the CLI usage handler, making a
 * runner crash indistinguishable from a refusal with exit 2.
 */
export async function runCodexCommand(argv) {
  installRunnerCrashBoundary(Boolean(workerDirFrom(argv)));
  try {
    return await runCodex(argv);
  } catch (err) {
    queueMicrotask(() => { throw err; });
    return new Promise(() => {});
  }
}

if (invokedDirectly) {
  runCodexCommand(process.argv.slice(2)).then((exitCode) => {
    if (exitCode !== undefined) process.exitCode = exitCode;
  });
}
