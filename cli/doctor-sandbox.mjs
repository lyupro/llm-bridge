/** Detects the dead sandbox before an order, after the 2026-09-16, 2026-09-25 and 2026-10-10 refusals. */
import fs from 'node:fs';
import path from 'node:path';
import { check } from './doctor-format.mjs';
import { loadHomeSandboxSetup } from './home-sandbox-setup.mjs';
import { repositoryRoot } from './hosts.mjs';
import { sandboxModeFor } from '../src/home/lib/runner/codex-args.mjs';
import { PROBED_PLATFORMS, probeSandbox } from '../src/home/lib/runner/sandbox-probe.mjs';
import { formatSandboxDiagnosis } from '../src/home/lib/runner/sandbox-diagnosis.mjs';
import { roomForSubprocess, setupWaitMs, startStartupDeadline } from '../src/home/lib/runner/startup-timing.mjs';

// Probe reasons are full sentences; joining one to "; probed folder" printed "process.; probed" live.
const clause = (reason) => String(reason).replace(/\.$/, '');

const SANDBOX_AGENTS = ['codex-scout', 'codex-build'];

function sandboxFolder(root) {
  return `${root} (${fs.existsSync(path.join(root, '.git')) ? 'git repository' : 'current folder'})`;
}

async function liveSandboxChecks({ codex, root, probe, platform, timeoutMs, deadline }) {
  const results = [];
  // Plan_57: concurrent helper setups race on one access-rights state file. Keep both forms sequential.
  for (const agent of SANDBOX_AGENTS) {
    // OW-150 (2026-12-22): keep each mode within the diagnosis deadline. Protocol 1 treats
    // a probe result with no attempts as an interruption, so leave unstarted modes out.
    if (PROBED_PLATFORMS.has(platform) && !roomForSubprocess(deadline, timeoutMs)) break;
    const result = await probe({ agent, repo: root, platform, timeoutMs, codex, deadline });
    if (!['alive', 'dead', 'inconclusive', 'skipped', 'budget-exhausted'].includes(result.outcome)) {
      throw new Error(`unknown sandbox probe outcome: ${result.outcome}`);
    }
    results.push(result);
    // Plan_57: if taskkill fails, only cmd.exe dies; Codex may still update shared sandbox state.
    if (result.outcome === 'inconclusive' || result.outcome === 'budget-exhausted') break;
  }
  return results;
}

function probeRows(results, folder, platform) {
  return SANDBOX_AGENTS.map((agent, index) => {
    const key = `sandbox:${sandboxModeFor(agent)}`;
    const result = results[index];
    if (result === undefined) {
      const reason = results[0]?.outcome === 'inconclusive'
        ? 'the read-only probe was inconclusive' : 'the sandbox check ran out of time';
      return check(key, 'warn', `not probed: ${reason}; rerun llm-bridge doctor; probed folder: ${folder}`);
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
      case 'budget-exhausted':
        return check(key, 'warn', `readiness not established: ${clause(result.reason)}; rerun llm-bridge doctor; probed folder: ${folder}`);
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
  timeoutMs = 15_000, loadSandboxSetup = loadHomeSandboxSetup, deadline = startStartupDeadline(),
} = {}) {
  // OW-134b3 D3: reject missing identity before entering the sandbox setup lock.
  if (codexAvailable === true && !codex?.executable) {
    throw new TypeError('sandboxChecks requires the Codex identity when Codex is available');
  }
  let folder;
  const runLiveChecks = () => {
    const root = repositoryRoot(cwd);
    folder = sandboxFolder(root);
    return liveSandboxChecks({ codex, root, probe, platform, timeoutMs, deadline });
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
    refreshed = await loaded.sandboxSetup.refreshSandboxSetup({ env: process.env, waitMs: setupWaitMs('doctor', deadline) }, {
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
