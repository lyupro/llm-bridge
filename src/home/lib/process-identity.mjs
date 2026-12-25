/**
 * Answers whether a recorded pid belongs to the process that started this run.
 *
 * Signal 0 is the cheap usual probe. A permission error means only that a process exists, not
 * that it is this run's process, so a stale or missing heartbeat falls through to the OS start
 * time probe. `foreign` is a known-dead diagnostic for callers that need to explain pid reuse;
 * readers treat it like `dead`, while `unverified` remains fail-open.
 * The OS start-time probe is bounded because callers hold the attempt gate (OW-098 7.4g7).
 */
import { spawnSync } from 'node:child_process';
import { heartbeatAge, HEARTBEAT_STALE_MS } from './heartbeat.mjs';
import { readListedProcessStart } from './process-start-listing.mjs';
import { PROCESS_START_PROBE_TIMEOUT_MS, STORED_PROCESS_START } from './process-start-snapshot.mjs';

export { markStoredProcessStartProbe, PROCESS_START_PROBE_TIMEOUT_MS } from './process-start-snapshot.mjs';

export const IDENTITY_ALIVE = 'alive';
export const IDENTITY_DEAD = 'dead';
export const IDENTITY_FOREIGN = 'foreign';
export const IDENTITY_UNVERIFIED = 'unverified';
export const PROCESS_START_TOLERANCE_MS = 1_000;
export const LEGACY_START_GRACE_MS = 30_000;

const signalZero = (pid) => process.kill(pid, 0);

function defaultCommandRunner(command, args) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: PROCESS_START_PROBE_TIMEOUT_MS,
  });
}

function timestamp(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function commandStartTime(pid, commandRunner = defaultCommandRunner) {
  try {
    const command = process.platform === 'win32' ? 'powershell.exe' : 'ps';
    const args = process.platform === 'win32'
      ? [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          // Get-Process answers only for processes of the same user, and the pid this exists to
          // recognise was taken by a SYSTEM service — so CIM has to answer after it. Get-CimInstance
          // returns CreationDate as a DateTime already; the DMTF converter belongs to the older
          // Get-WmiObject and throws "dmtfDate out of range" on this value, which cost this probe
          // its whole purpose once. No $ErrorActionPreference = 'Stop' either: one failing source
          // must fall through to the next rather than end the script.
          [
            `$process = Get-Process -Id ${pid} -ErrorAction SilentlyContinue`,
            "if ($process) { try { $start = $process.StartTime; if ($start) { $start.ToUniversalTime().ToString('o'); exit 0 } } catch {} }",
            `$cim = Get-CimInstance Win32_Process -Filter \"ProcessId=${pid}\" -ErrorAction SilentlyContinue`,
            "if ($cim -and $cim.CreationDate) { $cim.CreationDate.ToUniversalTime().ToString('o') }",
          ].join('; '),
        ]
      : ['-o', 'lstart=', '-p', String(pid)];
    const result = commandRunner(command, args);
    if (!result || result.error || result.status !== 0) return null;
    const output = String(result.stdout ?? '').trim();
    return timestamp(output);
  } catch {
    return null;
  }
}

function heartbeatIsFreshForIdentity(runDir, now) {
  if (typeof runDir !== 'string' || !runDir.trim()) return false;
  const age = heartbeatAge(runDir, now);
  // isHeartbeatFresh() deliberately treats a missing file as fresh for pre-Plan_20 records.
  // Identity is stricter: a missing heartbeat proves nothing about THIS process, so it must probe.
  return age !== null && age <= HEARTBEAT_STALE_MS;
}

function optionsFor(input) {
  return input && typeof input === 'object' ? input : {};
}

function validPid(pid) {
  return Number.isInteger(pid) && pid > 0 && pid <= 0x7fff_ffff;
}

export function processAlive(pid, kill = signalZero) {
  if (!validPid(pid)) return false;
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EACCES' || error?.code === 'EPERM';
  }
}

function signalIdentity(pid, kill, invalidSignalIdentity) {
  try {
    kill(pid, 0);
  } catch (error) {
    if (error?.code === 'ESRCH') return IDENTITY_DEAD;
    if (error?.code === 'EINVAL') return invalidSignalIdentity;
    if (error?.code !== 'EACCES' && error?.code !== 'EPERM') return IDENTITY_UNVERIFIED;
  }
  return IDENTITY_ALIVE;
}

function readStartTime(pid, probe, options) {
  try {
    const start = timestamp(probe ? probe(pid, options) : commandStartTime(pid, options.commandRunner));
    if (probe?.[STORED_PROCESS_START] && (!Number.isFinite(start) || start <= 0)) return null;
    return start;
  } catch {
    return null;
  }
}

function startProbe(probe, options) {
  return probe || (options.commandRunner === undefined ? readListedProcessStart : undefined);
}

function compareStartTimes(actualStart, recordedStart, laterOnly) {
  const difference = actualStart - recordedStart;
  if (Math.abs(difference) <= PROCESS_START_TOLERANCE_MS) return IDENTITY_ALIVE;
  // OW-149 (2026-12-24): an earlier stored start can belong to a prior holder of a PID
  // that the recorded worker acquired after sampling. Only a later start proves reuse.
  if (laterOnly && !(difference > PROCESS_START_TOLERANCE_MS)) return IDENTITY_UNVERIFIED;
  return IDENTITY_FOREIGN;
}

function finishedWorkerIdentity(status, actualStart) {
  if (!Number.isFinite(actualStart) || actualStart <= 0) return IDENTITY_UNVERIFIED;

  // OW-149 (2026-12-22): a reused pid blocked continuation while the old heartbeat
  // was still fresh. Only a later start proves reuse. The OS may report an earlier
  // start than performance.timeOrigin even for the same worker.
  const recordedStart = timestamp(status.process_started_at);
  if (Number.isFinite(recordedStart) && recordedStart > 0) {
    return compareStartTimes(actualStart, recordedStart, true);
  }

  // The worker still existed when it wrote finished_at, even on legacy records.
  const finishedAt = timestamp(status.finished_at);
  return Number.isFinite(finishedAt) && finishedAt > 0 && actualStart > finishedAt + PROCESS_START_TOLERANCE_MS
    ? IDENTITY_FOREIGN
    : IDENTITY_UNVERIFIED;
}

// D22 requires OS identity evidence before an external closer can act on its recorded owner.
export function ownerDeparture(options) {
  const { pid, processStartedAt, kill = signalZero } = options;
  if (!validPid(pid) || !Number.isFinite(processStartedAt) || processStartedAt <= 0) {
    return IDENTITY_UNVERIFIED;
  }
  const signal = signalIdentity(pid, kill, IDENTITY_UNVERIFIED);
  if (signal !== IDENTITY_ALIVE) return signal;

  const probe = startProbe(options.probe, options);
  const actualStart = readStartTime(pid, probe, options);
  if (!Number.isFinite(actualStart)) return IDENTITY_UNVERIFIED;
  return compareStartTimes(actualStart, processStartedAt, probe?.[STORED_PROCESS_START] === true);
}

/**
 * Return alive/dead/unverified, with foreign as the explicit known-not-this-run case.
 *
 * The probe and signal-0 runner are injectable so tests can exercise every branch without
 * touching a real process. `commandRunner` receives the same command/arguments pair as spawnSync.
 */
export function processIdentity(input = {}) {
  const options = optionsFor(input);
  const status = options.status && typeof options.status === 'object' ? options.status : options;
  const pid = options.pid ?? status.pid;
  if (!validPid(pid)) return IDENTITY_DEAD;

  const finishedWorker = status.state === 'finished' && options.finishedWorker === true;
  const kill = options.kill || options.signalZero || signalZero;
  const signal = signalIdentity(pid, kill, finishedWorker ? IDENTITY_UNVERIFIED : IDENTITY_DEAD);
  if (signal !== IDENTITY_ALIVE) return signal;

  const probe = startProbe(options.probe || options.processStartProbe, options);
  const stored = probe?.[STORED_PROCESS_START] === true;
  const hasRecordedStart = Object.hasOwn(status, 'process_started_at');
  const startPending = hasRecordedStart && (status.process_started_at === null || status.process_started_at === '');
  // OW-149 (2026-12-24): the launcher publishes the PID before the worker records its start.
  // A listing taken before the handoff cannot use the launcher's started_at to rule out the worker.
  if (stored && !finishedWorker && startPending) return IDENTITY_UNVERIFIED;

  const now = options.now ?? Date.now();
  if (!finishedWorker && !options.ignoreHeartbeat && heartbeatIsFreshForIdentity(options.runDir, now)) {
    return IDENTITY_ALIVE;
  }

  const processStartedAt = readStartTime(pid, probe, options);
  if (finishedWorker) return finishedWorkerIdentity(status, processStartedAt);
  if (processStartedAt === null) return IDENTITY_UNVERIFIED;

  if (hasRecordedStart && !startPending) {
    const recordedStart = timestamp(status.process_started_at);
    if (recordedStart === null) return IDENTITY_UNVERIFIED;
    return compareStartTimes(processStartedAt, recordedStart, stored);
  }

  const startedAt = timestamp(status.started_at);
  if (startedAt === null) return IDENTITY_UNVERIFIED;
  return processStartedAt > startedAt + LEGACY_START_GRACE_MS
    ? IDENTITY_FOREIGN
    : IDENTITY_ALIVE;
}

export const probeProcessStart = commandStartTime;
