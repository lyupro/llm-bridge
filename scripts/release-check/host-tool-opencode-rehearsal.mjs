/**
 * Plan_84 journal 2026-12-07 ~11:55 and ~12:05 hands off the data-root and turn
 * witnesses from qualification. Advisor 2026-12-06_235223_plan84-s4c3b-rehearsal-20261206
 * chose one-profile-sequential so the first guard can prove that seeded history survives.
 */
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readWitness } from './host-tool-opencode-case.mjs';
import {
  openCodeCasePolicy, OPENCODE_MIGRATION_TABLES, OPENCODE_PRIVATE_TABLES,
} from './host-tool-opencode-case-policy.mjs';
import { compareDataRoot } from './host-tool-opencode-data-compare.mjs';
import { snapshotDataRoot } from './host-tool-opencode-data-snapshot.mjs';
import { openCodeLogValidator } from './host-tool-opencode-log-policy.mjs';
import { PLUGIN_DIR, qualifyOpenCode } from './host-tool-opencode-qualify.mjs';

const inconclusive = (...reasons) => ({ status: 'inconclusive', reasons });
const LOG_PATH = 'log/opencode.log';
const HOME_LIB = fileURLToPath(new URL('../../src/home/lib', import.meta.url));
const LOG_EVIDENCE_INVALID = 'log-evidence-invalid';

function rehearsalVerdict(seed, success) {
  const cases = { seed, success };
  return { accepted: Object.values(cases).every(({ status }) => status === 'pass'), cases };
}

function stopAtSeed(reason) {
  return rehearsalVerdict(inconclusive(reason), inconclusive('seed-not-passed'));
}

function seedSnapshotProblem(snapshot, sessionId) {
  if (snapshot.integrityText !== 'ok') return 'seed-integrity-unproven';
  if (!OPENCODE_MIGRATION_TABLES.every((name) => snapshot.getTable(name)?.rowCount > 0)) {
    return 'seed-migration-ledger-empty';
  }
  const sessions = snapshot.getTable('session_v2');
  if (!sessions || !Array.from(sessions.keyedRows.values()).some(({ key }) =>
    key.length === 1 && key[0] === sessionId)) return 'seed-session-missing';
  return null;
}

function compareSuccess(before, after, policy, evidence, validateLogSuffix) {
  const { sessionKnown, sessionReused, qualified, toolResultExact, timedOut, logEvidenceInvalid } = evidence;
  const reasons = [];
  if (timedOut) reasons.push('turn-timed-out');
  if (!sessionKnown) reasons.push('session-unwitnessed');
  if (sessionReused) reasons.push('seed-session-reused');
  if (sessionKnown && !timedOut) {
    if (!qualified) reasons.push('turn-not-qualified');
    if (!toolResultExact) reasons.push('tool-result-not-exact');
  }
  const behavioralFailure = sessionReused || (sessionKnown && !timedOut && (!qualified || !toolResultExact));
  if (logEvidenceInvalid) reasons.push(LOG_EVIDENCE_INVALID);
  const comparison = compareDataRoot(before, after, policy, { validateLogSuffix });
  const logFailure = comparison.reasons.includes('log-changed') || comparison.reasons.includes('log-record-unauthorized');
  // Without a session witness, rejection of new rows can also make normal DB churn
  // appear unauthorized. Changes to existing rows or credentials still prove a violation.
  const dataFailure = comparison.verdict === 'fail' && (sessionKnown || comparison.reasons.some((reason) =>
    !['insert-unauthorized', 'parent-unauthorized', 'inventory-changed'].includes(reason)));
  let status = 'inconclusive';
  if (behavioralFailure || dataFailure || logFailure || logEvidenceInvalid) status = 'fail';
  else if (!reasons.length && comparison.verdict === 'pass') status = 'pass';
  return {
    status, reasons: [...reasons, ...comparison.reasons], comparison: comparison.verdict, counts: comparison.counts,
  };
}

async function runRehearsal({ opencodeExecutable, baseEnv, dataRoot, caseTreesParent, scratchParent, test }) {
  const runTurn = async (name) => {
    const turnTest = test && {
      ...test, sessionId: `ses_rehearsal_${name}`, ...test[name], tree: caseTreesParent,
    };
    return qualifyOpenCode({
      opencodeExecutable, baseEnv, dataRoot, caseParent: caseTreesParent, test: turnTest,
    });
  };
  const snapshot = () => snapshotDataRoot(path.join(dataRoot, 'opencode'), {
    scratchParent, privateTables: OPENCODE_PRIVATE_TABLES, appendLogs: [LOG_PATH],
  });

  const { verdict: seed } = await runTurn('seed');
  if (!seed.quiet) return stopAtSeed('quiet-unproven');
  if (!seed.qualified || !seed.sessionId) return stopAtSeed('seed-not-qualified');
  let before;
  try {
    before = await snapshot();
  } catch {
    return stopAtSeed('before-snapshot-error');
  }
  const problem = seedSnapshotProblem(before, seed.sessionId);
  if (problem) return stopAtSeed(problem);
  const seedPass = { status: 'pass', reasons: [] };

  const startMs = Date.now();
  const { root, launches, verdict } = await runTurn('success');
  const endMs = Date.now();
  const { quiet, sessionId, projectWorktree, qualified, toolResultExact, timedOut } = verdict;
  if (!quiet) return rehearsalVerdict(seedPass, inconclusive('quiet-unproven'));
  const sessionKnown = Boolean(sessionId);
  const sessionReused = sessionId === seed.sessionId;
  // Freeze authorization from the turn witnesses before inspecting any of its writes.
  // A missing or reused witness cannot authorize new session-linked rows.
  const policy = openCodeCasePolicy({
    sessionIds: sessionKnown && !sessionReused ? [sessionId] : [], projectWorktree, allowDatabaseChurn: true,
  });
  await test?.beforeAfterSnapshot?.({ dataRoot, seedSessionId: seed.sessionId, caseRoot: root });
  // D11 and docs/plans/recon/arbiter-plan84-s4c3b3-log-2026-12-07.md require
  // freezing independent launch evidence before the after snapshot so the log cannot authorize itself.
  let validateLogSuffix;
  let logEvidenceInvalid = false;
  try {
    const witness = await readWitness(path.join(root, 'capture', 'pids.jsonl'));
    const hostWitnesses = witness.split(/\r?\n/u).filter(Boolean)
      .map((line) => JSON.parse(line)).filter(({ role }) => role === 'host');
    const programData = process.env.ProgramData;
    validateLogSuffix = openCodeLogValidator({
      logPath: LOG_PATH, launches, hostWitnesses,
      caseRoots: {
        project: projectWorktree, home: path.join(root, 'home'), configDir: path.join(root, 'config', 'opencode'),
      },
      pluginDir: PLUGIN_DIR, moduleRoots: [HOME_LIB, PLUGIN_DIR],
      systemRoots: programData === undefined ? [] : [programData],
      window: { startMs, endMs }, allowBootstrap: false,
    });
  } catch {
    logEvidenceInvalid = true;
  }
  // A quiet behavioral failure can still have changed the seeded profile.
  let after;
  try {
    after = await snapshot();
  } catch {
    if (logEvidenceInvalid) {
      return rehearsalVerdict(seedPass, { status: 'fail', reasons: [LOG_EVIDENCE_INVALID, 'after-snapshot-error'] });
    }
    return rehearsalVerdict(seedPass, inconclusive('after-snapshot-error'));
  }
  return rehearsalVerdict(seedPass, compareSuccess(before, after, policy, {
    sessionKnown, sessionReused, qualified, toolResultExact, timedOut, logEvidenceInvalid,
  }, validateLogSuffix));
}

/**
 * onCase receives each owned directory path followed by its role.
 * Fake settings are shared unless overridden by test.seed or test.success.
 */
export async function rehearseOpenCode({ opencodeExecutable, baseEnv = process.env, onCase, test }) {
  if (test && !path.isAbsolute(test.tree ?? '')) {
    throw new TypeError('Tests require an absolute path for the isolated test tree.');
  }
  const parent = await realpath(test ? test.tree : os.tmpdir());
  const dataRoot = await mkdtemp(path.join(parent, 'opencode-data-'));
  const caseTreesParent = await mkdtemp(path.join(parent, 'opencode-cases-'));
  const scratchParent = await mkdtemp(path.join(parent, 'opencode-snapshots-'));
  const roots = { dataRoot, caseTreesParent, scratchParent };
  for (const [role, root] of Object.entries(roots)) onCase?.(root, role);
  const inputs = { opencodeExecutable, baseEnv, ...roots };
  return runRehearsal({ ...inputs, test });
}

async function main(args) {
  const { values } = parseArgs({ args, options: { 'opencode-executable': { type: 'string' } } });
  const opencodeExecutable = values['opencode-executable'];
  if (!opencodeExecutable || !path.isAbsolute(opencodeExecutable)) {
    console.error('Use --opencode-executable with an absolute path to the executable.');
    return 2;
  }
  const verdict = await rehearseOpenCode({
    opencodeExecutable,
    onCase: (root, role) => console.error(`Rehearsal ${role} ${root}`),
  });
  console.log(JSON.stringify(verdict));
  return verdict.accepted ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch {
    console.error('rehearsal-error');
    process.exitCode = 2;
  }
}
