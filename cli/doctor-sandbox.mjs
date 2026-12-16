/** Detects the dead sandbox before an order, after the 2026-09-16, 2026-09-25 and 2026-10-10 refusals. */
import fs from 'node:fs';
import path from 'node:path';
import { check } from './doctor-format.mjs';
import { loadHomeSandboxObservation } from './home-sandbox-observation.mjs';
import { repositoryRoot } from './hosts.mjs';
import { brandStateDir } from '../src/home/lib/brand-home.mjs';
import { sandboxModeFor } from '../src/home/lib/runner/codex-args.mjs';
import { probeSandbox } from '../src/home/lib/runner/sandbox-probe.mjs';
import { formatSandboxDiagnosis } from '../src/home/lib/runner/sandbox-diagnosis.mjs';

// Probe reasons are full sentences; joining one to "; probed folder" printed "process.; probed" live.
const clause = (reason) => String(reason).replace(/\.$/, '');

// Plan_78 B4a: a timed-out attempt ends its form: at most 15 s plus ~15 s stopping
// (taskkill 10 s, then stop grace). Only one form can time out with the guard below;
// including the version check and a 5 s setup-lock wait, this stays under the host shell's 120 s default.
const SETUP_LOCK_WAIT_MS = 5_000;
const SANDBOX_AGENTS = ['codex-scout', 'codex-build'];

function sandboxFolder(root) {
  return `${root} (${fs.existsSync(path.join(root, '.git')) ? 'git repository' : 'current folder'})`;
}

async function liveSandboxChecks({ codexAvailable, codex, cwd, probe, platform, timeoutMs }) {
  const root = repositoryRoot(cwd);
  const folder = sandboxFolder(root);
  const rows = [];
  let readOnlyInconclusive = false;
  // Plan_57: concurrent helper setups race on one access-rights state file. Keep both forms sequential.
  for (const agent of SANDBOX_AGENTS) {
    const key = `sandbox:${sandboxModeFor(agent)}`;
    if (codexAvailable === false) {
      rows.push(check(key, 'warn', `not probed: Codex CLI is unavailable; folder: ${folder}`));
      continue;
    }
    // Plan_57: if taskkill fails, only cmd.exe dies; Codex may still update shared sandbox state.
    if (agent === 'codex-build' && readOnlyInconclusive) {
      rows.push(check(key, 'warn', `not probed: the read-only probe was inconclusive; rerun llm-bridge doctor; probed folder: ${folder}`));
      continue;
    }
    const result = await probe({ agent, repo: root, platform, timeoutMs, codex });
    if (agent === 'codex-scout') readOnlyInconclusive = result.outcome === 'inconclusive';
    switch (result.outcome) {
      case 'alive':
        rows.push(check(key, 'ok', `${clause(result.reason)}; probed folder: ${folder}`));
        break;
      case 'dead': {
        const diagnosis = result.diagnosis == null
          ? ['No sandbox log diagnosis is available.'] : formatSandboxDiagnosis(result.diagnosis);
        rows.push(check(key, 'fail', [
          result.reason,
          ...diagnosis.map((line) => `    ${line}`),
          '    Repair the host sandbox and rerun llm-bridge doctor.',
          `    Probed folder: ${folder}`,
        ].join('\n')));
        break;
      }
      case 'inconclusive':
        rows.push(check(key, 'warn', `readiness not established: ${clause(result.reason)}; probed folder: ${folder}`));
        break;
      case 'skipped':
        rows.push(check(key, 'warn', `not probed on ${platform}: the package has never observed this platform's sandbox; folder: ${folder}`));
        break;
      default:
        throw new Error(`unknown sandbox probe outcome: ${result.outcome}`);
    }
  }
  return rows;
}

export async function sandboxChecks({
  codexAvailable, codex, homeRoot, cwd = process.cwd(), probe = probeSandbox, platform = process.platform,
  timeoutMs = 15_000, loadSandboxObservation = loadHomeSandboxObservation,
} = {}) {
  // OW-134b3 D3: reject missing identity before entering the sandbox setup lock.
  if (codexAvailable === true && !codex?.executable) {
    throw new TypeError('sandboxChecks requires the Codex identity when Codex is available');
  }
  const runLiveChecks = () => liveSandboxChecks({ codexAvailable, codex, cwd, probe, platform, timeoutMs });
  const withCacheWarning = async (value) => [...await runLiveChecks(), check('sandboxCache', 'warn', value)];
  if (codexAvailable === false) return withCacheWarning('not touched: Codex CLI is unavailable');
  if (platform !== 'win32') return withCacheWarning(`not touched: sandbox observations are Windows-only (${platform})`);

  const loaded = await loadSandboxObservation('doctor', { homeRoot });
  if ('error' in loaded) return withCacheWarning(`cached observations were not cleared; ${loaded.error}`);

  // OW-134b2: A launcher may be probing or waiting on UAC while it holds this lock.
  const withoutProbes = (reason, cacheWarning) => {
    const folder = sandboxFolder(repositoryRoot(cwd));
    const rows = SANDBOX_AGENTS.map((agent) =>
      check(`sandbox:${sandboxModeFor(agent)}`, 'warn', `not probed: ${reason}; folder: ${folder}`));
    return [...rows, check('sandboxCache', 'warn', cacheWarning)];
  };

  let liveChecks;
  let refreshed;
  try {
    refreshed = await loaded.sandboxObservation.refreshSandboxSetup({
      stateDir: brandStateDir(loaded.root), env: process.env, waitMs: SETUP_LOCK_WAIT_MS,
    }, () => {
      liveChecks = runLiveChecks();
      return liveChecks;
    });
  } catch (error) {
    // A failing live check must never restart the probes outside the setup lock.
    if (liveChecks) throw error;
    return withoutProbes(
      `sandbox setup lock could not be acquired: ${error.message}; rerun llm-bridge doctor`,
      `sandbox setup lock could not be acquired; cached observations were not cleared: ${error.message}`,
    );
  }

  switch (refreshed.state) {
    case 'revoked':
      return [...refreshed.value, check('sandboxCache', 'ok', 'cleared; the next run probes the sandbox once')];
    case 'contended':
      return withoutProbes(
        'another sandbox check holds the setup lock; rerun llm-bridge doctor',
        'another sandbox check holds the setup lock; cached observations were not cleared; rerun llm-bridge doctor',
      );
    case 'revoke-failed':
      return [...refreshed.value, check('sandboxCache', 'warn',
        `cached observations were not cleared: ${refreshed.error.message}; rerun llm-bridge doctor`)];
    case 'unsupported':
      return withCacheWarning('not touched: the installed home does not support sandbox observations on this platform');
    default:
      throw new Error(`unknown sandbox refresh state: ${refreshed.state}`);
  }
}
