/** Detects the dead sandbox before an order, after the 2026-09-16, 2026-09-25 and 2026-10-10 refusals. */
import fs from 'node:fs';
import path from 'node:path';
import { check } from './doctor-format.mjs';
import { loadHomeSandboxSetup } from './home-sandbox-setup.mjs';
import { repositoryRoot } from './hosts.mjs';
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

async function liveSandboxChecks({ codex, root, probe, platform, timeoutMs }) {
  const results = [];
  // Plan_57: concurrent helper setups race on one access-rights state file. Keep both forms sequential.
  for (const agent of SANDBOX_AGENTS) {
    const result = await probe({ agent, repo: root, platform, timeoutMs, codex });
    if (!['alive', 'dead', 'inconclusive', 'skipped'].includes(result.outcome)) {
      throw new Error(`unknown sandbox probe outcome: ${result.outcome}`);
    }
    results.push(result);
    // Plan_57: if taskkill fails, only cmd.exe dies; Codex may still update shared sandbox state.
    if (result.outcome === 'inconclusive') break;
  }
  return results;
}

function probeRows(results, folder, platform) {
  return SANDBOX_AGENTS.map((agent, index) => {
    const key = `sandbox:${sandboxModeFor(agent)}`;
    const result = results[index];
    if (result === undefined) {
      return check(key, 'warn', `not probed: the read-only probe was inconclusive; rerun llm-bridge doctor; probed folder: ${folder}`);
    }
    switch (result.outcome) {
      case 'alive':
        return check(key, 'ok', `${clause(result.reason)}; probed folder: ${folder}`);
      case 'dead': {
        const diagnosis = result.diagnosis == null
          ? ['No sandbox log diagnosis is available.'] : formatSandboxDiagnosis(result.diagnosis);
        return check(key, 'fail', [
          result.reason,
          ...diagnosis.map((line) => `    ${line}`),
          '    Repair the host sandbox and rerun llm-bridge doctor.',
          `    Probed folder: ${folder}`,
        ].join('\n'));
      }
      case 'inconclusive':
        return check(key, 'warn', `readiness not established: ${clause(result.reason)}; probed folder: ${folder}`);
      case 'skipped':
        return check(key, 'warn', `not probed on ${platform}: the package has never observed this platform's sandbox; folder: ${folder}`);
    }
  });
}

function localRetryTime(retryAt) {
  const timestamp = typeof retryAt === 'string' ? Date.parse(retryAt) : NaN;
  return Number.isFinite(timestamp)
    ? new Date(timestamp).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'medium' })
    : 'the two-minute pause ends';
}

export async function sandboxChecks({
  codexAvailable, codex, homeRoot, cwd = process.cwd(), probe = probeSandbox, platform = process.platform,
  timeoutMs = 15_000, loadSandboxSetup = loadHomeSandboxSetup,
} = {}) {
  // OW-134b3 D3: reject missing identity before entering the sandbox setup lock.
  if (codexAvailable === true && !codex?.executable) {
    throw new TypeError('sandboxChecks requires the Codex identity when Codex is available');
  }
  let folder;
  const runLiveChecks = () => {
    const root = repositoryRoot(cwd);
    folder = sandboxFolder(root);
    return liveSandboxChecks({ codex, root, probe, platform, timeoutMs });
  };
  const withProbeRows = (results, status, value) =>
    [...probeRows(results, folder, platform), check('sandboxCache', status, value)];
  const withoutProbes = (reason, cacheWarning) => {
    const folder = sandboxFolder(repositoryRoot(cwd));
    const rows = SANDBOX_AGENTS.map((agent) =>
      check(`sandbox:${sandboxModeFor(agent)}`, 'warn', `not probed: ${reason}; folder: ${folder}`));
    return [...rows, check('sandboxCache', 'warn', cacheWarning)];
  };
  if (codexAvailable === false) return withoutProbes('Codex CLI is unavailable', 'not touched: Codex CLI is unavailable');
  if (platform !== 'win32') {
    return withProbeRows(await runLiveChecks(), 'warn', `not touched: the shared sandbox record is Windows-only (${platform})`);
  }

  // OW-134 D5: the installed transaction owns every Windows check, even when its record is unavailable.
  const loaded = await loadSandboxSetup('doctor', { homeRoot });
  if ('error' in loaded) return withoutProbes(loaded.error, `shared sandbox record was not touched: ${loaded.error}`);

  let checkStarted = false;
  let refreshed;
  try {
    refreshed = await loaded.sandboxSetup.refreshSandboxSetup({ env: process.env, waitMs: SETUP_LOCK_WAIT_MS }, {
      check() {
        checkStarted = true;
        return runLiveChecks();
      },
    });
  } catch (error) {
    // A failing live check must never restart the probes outside the setup lock.
    if (checkStarted) throw error;
    return withoutProbes(
      `sandbox setup lock could not be acquired: ${error.message}; rerun llm-bridge doctor`,
      `sandbox setup lock could not be acquired; shared sandbox record was not touched: ${error.message}`,
    );
  }

  switch (refreshed.state) {
    case 'unsupported': {
      const reason = 'the installed home does not support the setup lock on this platform';
      return withoutProbes(reason, `not touched: ${reason}`);
    }
    case 'contended':
      return withoutProbes(
        'another sandbox check holds the setup lock; rerun llm-bridge doctor',
        'another sandbox check holds the setup lock; shared sandbox record was not touched; rerun llm-bridge doctor',
      );
    case 'deferred': {
      const reason = `an earlier sandbox check did not finish; rerun llm-bridge doctor after ${localRetryTime(refreshed.retryAt)}`;
      return withoutProbes(reason, reason);
    }
    case 'storage-failed':
      return withoutProbes(refreshed.error.message, `shared sandbox record could not be read or written: ${refreshed.error.message}`);
    case 'checked': {
      const { result, publication } = refreshed;
      if (publication.state === 'skipped' && publication.reason === 'force-live') {
        return withProbeRows(result, 'ok', 'cleared; the next run probes the sandbox once');
      }
      const detail = publication.error?.message ?? publication.reason ?? publication.state;
      return withProbeRows(result, 'warn', `the result could not be recorded, so the next check may wait up to two minutes: ${detail}`);
    }
    case 'interrupted':
      return withProbeRows(refreshed.result, 'warn',
        `the check did not finish; the next sandbox check can start after ${localRetryTime(refreshed.retryAt)}`);
    default:
      throw new Error(`unknown sandbox refresh state: ${refreshed.state}`);
  }
}
