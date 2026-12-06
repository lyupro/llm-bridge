/** Records a Plan_84 D6 Claude Code attempt from three isolated V, R1, and R2 sessions. */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseHostVersion } from '../../cli/host-contract.mjs';
import { resolveCommandOnPath } from '../../src/home/lib/command-path.mjs';
import { isGitCommitId } from '../../src/home/lib/git-commit-id.mjs';
import { DENY_REASON, PROBE_TOOL } from './host-tool-claude/deny-hook.mjs';
import { runClaudeSession } from './host-tool-claude-session.mjs';
import { buildRefusalInput, buildVerbatimInput, parseClaudeStream } from './host-tool-claude-stream.mjs';
import { newAttempt, writeAttempt } from './host-tool-record.mjs';
import { exitCodeFor, judgeAttempt, judgeHostIdentity, judgeRefusal } from './host-tool-verdict.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const USAGE = 'Usage: npm run release-check:host-tool-claude -- --model <id> --cli stub|installed [--claude-executable <path>]';
const OPTIONS = new Set(['--model', '--cli', '--claude-executable']);
const MISSING_ORDER_ID = 'missing required header label "order id:"';
const OUTCOME_RANK = { failed: 0, inconclusive: 1, verified: 2 };

function parseOptions(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const [option, value] = argv.slice(index, index + 2);
    if (!OPTIONS.has(option) || Object.hasOwn(options, option) || !value?.trim() || value.startsWith('-')) return null;
    options[option] = value;
  }
  return options['--model'] && ['stub', 'installed'].includes(options['--cli']) ? options : null;
}

function matchedPair(stream, session) {
  if (!stream.version || session.sessionError || stream.problems.length || !stream.probeTools.includes(PROBE_TOOL)) return null;
  const [pair] = stream.pairs;
  if (stream.pairs.length !== 1 || pair.name !== PROBE_TOOL || pair.input?.role !== session.input.role
    || pair.input?.task_file !== session.input.task_file) return null;
  return pair;
}

function witnessedDeny(pair, denyText) {
  if (!pair || !denyText) return false;
  try {
    // Parsing the whole witness rejects extra lines and ties this hook invocation to the parent event.
    const witness = JSON.parse(denyText);
    return witness?.tool_name === pair.name && witness.tool_use_id === pair.id;
  } catch {
    return false;
  }
}

function refusalInput(caseId, { pair, session }) {
  const marker = caseId === 'R1'
    // D6 requires the fixture's document refusal, so demand the independent handler capture as well.
    ? (session.fixtureError?.includes(MISSING_ORDER_ID) ? session.fixtureError : null)
    : (witnessedDeny(pair, session.denyText) ? DENY_REASON : null);
  const refusal = buildRefusalInput(pair, { ...session, refusalMarker: marker });
  if (pair && !pair.isError) refusal.toolResult = '';
  return refusal;
}

function judgeCases(cases) {
  const { V, R1, R2 } = cases;
  const preflight = V.session.preflightVersion;
  const observed = Object.values(cases).map(({ stream }) => stream.version);
  const identity = { requested: preflight, preflight, session: observed.find((version) => version != null && version !== preflight) };
  const r1 = refusalInput('R1', R1);
  const r2 = refusalInput('R2', R2);
  const refusal = OUTCOME_RANK[judgeRefusal(r1).outcome] <= OUTCOME_RANK[judgeRefusal(r2).outcome] ? r1 : r2;
  const verdicts = judgeAttempt({
    identity,
    verbatim: buildVerbatimInput(V.pair?.isError ? null : V.pair, {
      expected: V.session.launchAttempts === 1 ? V.session.expected : null,
    }),
    refusal,
    reattach: null,
  });
  // The shared R judge counts CLI launches; R2 also forbids entry into the fixture's handler.
  if (R2.session.handlerEntries > 0 && !judgeHostIdentity(identity)) {
    verdicts.R = { outcome: 'failed', reason: 'side-effect-observed' };
  }
  return { verdicts, hostVersion: observed.find((version) => version && parseHostVersion(version) === version) ?? preflight };
}

export async function main(argv, deps = {}) {
  const stderr = deps.stderr ?? console.error;
  const stdout = deps.stdout ?? console.log;
  const options = parseOptions(argv);
  if (!options) {
    stderr(USAGE);
    return 2;
  }
  try {
    const env = deps.env ?? process.env;
    const executable = options['--claude-executable']
      ? path.resolve(options['--claude-executable']) : resolveCommandOnPath('claude', env);
    if (!executable) throw new Error('Claude Code was not found on PATH. Supply --claude-executable.');
    const cli = options['--cli'];
    const bridgeExecutable = cli === 'installed' ? resolveCommandOnPath('llm-bridge', env) : null;
    if (cli === 'installed' && !bridgeExecutable) throw new Error('llm-bridge was not found on PATH.');
    const spawnGit = deps.spawnGit ?? spawnSync;
    const gitOptions = {
      cwd: REPO, shell: false, windowsHide: true, timeout: 10_000, encoding: 'utf8',
    };
    const revision = spawnGit('git', ['rev-parse', 'HEAD'], gitOptions);
    const probeRevision = revision.stdout?.trim();
    if (revision.error || revision.status !== 0 || !isGitCommitId(probeRevision)) {
      throw new Error(`Cannot identify the probe revision: ${revision.error?.message ?? revision.stderr}`);
    }
    // The Plan_84 S3b3 attempt ran uncommitted code, so HEAD alone did not identify its source.
    const status = spawnGit('git', [
      '--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=no', '--ignore-submodules=untracked',
    ], gitOptions);
    if (status.error || status.status !== 0) {
      const reason = status.error?.message || status.stderr?.trim() || `git status exited with status ${status.status}`;
      throw new Error(`Cannot verify that tracked files are clean: ${reason}`);
    }
    if (status.stdout.trim()) {
      throw new Error('Tracked files have uncommitted changes. Commit or revert them before running the probe.');
    }
    const tmpRoot = deps.tmpRoot ?? os.tmpdir();
    const attemptDir = mkdtempSync(path.join(tmpRoot, 'llm-bridge-host-tool-claude-'));
    stdout(`Attempt diagnostics: ${attemptDir}`);
    const cases = {};
    for (const caseId of ['V', 'R1', 'R2']) {
      const session = await runClaudeSession({
        caseId, attemptDir, executable, bridgeExecutable, model: options['--model'], cli, env, tmpRoot, spawn: deps.spawn,
      });
      const stream = parseClaudeStream(readFileSync(session.streamPath, 'utf8'));
      cases[caseId] = { session, stream, pair: matchedPair(stream, session) };
      if (session.sessionError) stderr(`${caseId}: ${session.sessionError}`);
    }
    const { verdicts, hostVersion } = judgeCases(cases);
    const bridgeVersion = cases.V.session.bridgeVersion ?? JSON.parse(readFileSync(path.join(REPO, 'package.json'), 'utf8')).version;
    const record = newAttempt({
      id: deps.attemptId, host: 'claude-code', host_version: hostVersion, platform: process.platform,
      probe_revision: probeRevision, bridge_version: bridgeVersion, verdicts,
    });
    const file = await writeAttempt(record, { recordsDir: deps.recordsDir });
    for (const [probe, { outcome, reason }] of Object.entries(verdicts)) stdout(`${probe}: ${outcome} (${reason})`);
    stdout(`Attempt file: ${file}`);
    return exitCodeFor(verdicts);
  } catch (error) {
    stderr(`Claude host-tool probe: ${error.message}`);
    return 2;
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = await main(process.argv.slice(2));
}
