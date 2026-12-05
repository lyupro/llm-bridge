#!/usr/bin/env node
/**
 * Turns one Codex run directory into accounting plus a verdict:
 *   node write-meta.mjs <runDir> <agent> <exitCode>
 *
 * This is the public entry point for collecting a run's artifacts. It writes meta.json — accounting
 * for the two transport files — and derives the run status from what is actually on disk:
 * exit code, structured events, result file, git state.
 * A dispatcher agent therefore cannot report an outcome its own run does not support.
 *
 * The reply lines printed here ARE the reply. Agents forward this stdout verbatim
 * instead of composing prose, which is what keeps a delegated run at five lines.
 *
 * All agents go through this file: accounting and verdict must not fork into
 * three slightly different copies.
 *
 * The work itself lives in meta/, one concern per module: paths.mjs reads artifacts and
 * makes two spellings of a path meet, chain.mjs finds the earlier passes of the same task,
 * run-state.mjs keeps status.json honest, verdict.mjs decides OK/FAIL/LIMIT, reply.mjs
 * renders the lines. Importers name this file and nothing below it.
 */
import { EXIT } from './runner/exit-codes.mjs';
import { isRecordedStatus, recordedStatus } from './runner/recorded-statuses.mjs';
import { orderDiagnosticMessage } from './order-diagnostics.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeStatus } from './meta/run-state.mjs';
import { prepareVerdict, publishVerdict } from './meta/verdict-publication.mjs';
import { measureWriteRefusal } from './meta/write-refusal-measurement.mjs';
import { AGENTS } from './meta/reply.mjs';

export { expandDeclared, globToRegExp, readJson } from './meta/paths.mjs';
export { chainBaseline, chainRuns, taskFingerprint } from './meta/chain.mjs';
export { abortedPreStart, startedRuns } from './meta/pre-start.mjs';
export {
  abandonedBranchDrift,
  activeRun,
  activeRunDetails,
  markAbandoned,
  noRecountLine,
  writeFailure,
} from './meta/run-state.mjs';
export { outOfScope, reportVersusWork } from './meta/verdict.mjs';
export { RUNNER_VERSION, prepareVerdict, publishVerdict, renderReply } from './meta/verdict-publication.mjs';
export { AGENTS, writeStatus };

/**
 * Folder name a repository gets inside codex-runs. A repo whose own folder starts with a
 * dot (~/.claude, ~/.omc) would otherwise produce a hidden run folder that plain `ls` does
 * not show and that reads as a service directory rather than a project.
 */
export const projectFolder = (repoRoot) => path.basename(repoRoot).replace(/^\.+/, '') || 'repo';

/**
 * Reads the run directory, writes meta.json, resolves to {meta, reply}. `reply` is the
 * exact text a dispatcher is allowed to return. Async because a refused build awaits the
 * folder-rights measurement before meta.json is published (OW-092 D4).
 */
export async function collect(runDir, agent, exitCode, { measureWriteRefusal: measureFn = measureWriteRefusal } = {}) {
  return publishVerdict(await prepareVerdict(runDir, agent, exitCode, { measureWriteRefusal: measureFn }));
}

/**
 * Exit code numbers live in runner/exit-codes.mjs.
 * USAGE is the launcher's argument error and never comes from here.
 */
export function exitCodeFor(status) {
  // attach.mjs can have no recorded meta; absence is not an unknown status.
  if (status === null || status === undefined) return EXIT.FAIL;
  if (!isRecordedStatus(status)) {
    throw new Error(orderDiagnosticMessage('run-status-known', { status }));
  }
  return recordedStatus(status).exitCode;
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const [runDir, agent, exitCode] = process.argv.slice(2);
  if (!runDir || !agent) {
    console.error('usage: node write-meta.mjs <runDir> <agent> <exitCode>');
    process.exit(EXIT.FAIL);
  }
  // Let this module finish evaluating before loading the runner's settlement graph.
  import('./runner/run-attempt-close.mjs').then(async ({ decideAttemptMarker }) => {
    const { marker, diagnostic } = decideAttemptMarker(runDir);
    if (marker !== 'absent') {
      // OW-098 D22 gives terminal publication authority to the attempt owner.
      const reason = diagnostic === null ? marker : `${marker} (${diagnostic})`;
      console.error(`write-meta: cannot collect without terminal authority: ${reason.replace(/[\r\n\u2028\u2029]+/g, ' ')}`);
      process.exit(EXIT.FAIL);
    }
    const { meta, reply } = await collect(runDir, agent, exitCode);
    console.log(reply);
    process.exit(exitCodeFor(meta.status));
  });
}
