/** Reads bounded start-time observations in one OS call. */
import { spawnSync } from 'node:child_process';

export const PROCESS_START_PROBE_TIMEOUT_MS = 10_000;
// OW-149 D2: CLI and installed-home readers must carry the same mark across module copies.
export const STORED_PROCESS_START = Symbol.for('llm-bridge.stored-process-start');
const PID_LIST_LIMIT = 20_000;
const OUTPUT_LIMIT = 256 * 1024;
const UNKNOWN = markStoredProcessStartProbe(() => null);
const PS_FIELDS = ['-o', 'pid=', '-o', 'lstart='];
const POWERSHELL_FLAGS = ['-NoProfile', '-NonInteractive', '-Command'];
const WRITE_START = "function Write-Start($id, $date) { [Console]::WriteLine(('{0} {1}' -f $id, $date.ToUniversalTime().ToString('o', [Globalization.CultureInfo]::InvariantCulture))) }";

export function markStoredProcessStartProbe(probe) {
  return Object.defineProperty(probe, STORED_PROCESS_START, { value: true });
}

function boundedPids(pids) {
  const selected = new Set();
  let length = 0;
  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fff_ffff || selected.has(pid)) continue;
    length += String(pid).length + 1;
    // OW-147 D1 permits the overflow to remain unknown. Reserve room for the script and quoting.
    if (length > PID_LIST_LIMIT) break;
    selected.add(pid);
  }
  return selected;
}

function windowsArgs(pidList) {
  return [...POWERSHELL_FLAGS, [
    `$ids = @(${pidList})`,
    '$found = @{}',
    WRITE_START,
    'Get-Process -Id $ids -ErrorAction SilentlyContinue | ForEach-Object { try {',
    '  $start = $_.StartTime',
    '  if ($start) { Write-Start $_.Id $start; $found[[int]$_.Id] = $true }',
    '} catch {} }',
    '$unresolved = @($ids | Where-Object { -not $found.ContainsKey($_) })',
    'if ($unresolved.Count) {',
    "  $filter = ($unresolved | ForEach-Object { 'ProcessId=' + $_ }) -join ' OR '",
    '  try { Get-CimInstance Win32_Process -Filter $filter -ErrorAction Stop | ForEach-Object {',
    '    if ($_.CreationDate) { Write-Start $_.ProcessId $_.CreationDate }',
    '  } } catch { exit 1 }',
    '}',
  ].join('\n')];
}

function windowsListingArgs() {
  return [...POWERSHELL_FLAGS, [
    "$ErrorActionPreference = 'Stop'",
    'function Format-Start($id, $utc) {',
    "  if ([string]$id -cnotmatch '\\A[0-9]{1,10}\\z' -or [long]$id -gt 2147483647) { throw 'Invalid process ID' }",
    "  '{0} {1}' -f [int]$id, $utc.ToString('o', [Globalization.CultureInfo]::InvariantCulture)",
    '}',
    `$limit = ${OUTPUT_LIMIT}`,
    '$rows = [Text.StringBuilder]::new(16, $limit)',
    '$starts = @{}',
    '$cimFailed = $false',
    '$invalidRow = $false',
    // OW-149 D4 allows fallback after a partial enumeration. A row failure still poisons the listing.
    'try { Get-CimInstance Win32_Process -Property ProcessId,CreationDate -ErrorAction Stop | ForEach-Object {',
    '  try {',
    '    if ($null -eq $_.CreationDate) { return }',
    '    $utc = $_.CreationDate.ToUniversalTime()',
    '    $row = Format-Start $_.ProcessId $utc',
    '    $key = [int]$_.ProcessId',
    '    if ($key -ne 0 -and $starts.ContainsKey($key) -and $starts[$key] -ne $utc.Ticks) {',
    "      throw 'Conflicting process starts'",
    '    }',
    '    if ($rows.Length + $row.Length + [Environment]::NewLine.Length -ge $limit) {',
    "      throw 'Process listing output limit reached'",
    '    }',
    '    $starts[$key] = $utc.Ticks',
    '    [void]$rows.AppendLine($row)',
    '  } catch { $invalidRow = $true; throw }',
    '} } catch {',
    '  if ($invalidRow) { exit 1 }',
    '  $cimFailed = $true',
    '}',
    'if (-not $cimFailed) { [Console]::Write($rows.ToString()); return }',
    '$rows = $null',
    '$starts = $null',
    'try { Get-Process -ErrorAction Stop | ForEach-Object {',
    '  try { $start = $_.StartTime } catch { return }',
    '  if ($null -ne $start) { [Console]::WriteLine((Format-Start $_.Id ($start.ToUniversalTime()))) }',
    '} } catch { exit 1 }',
  ].join('\n')];
}

function windowsTime(value) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19)
    ? { time, stamp: value }
    : null;
}

function posixTime(value) {
  const fields = /^(\w{3}) (\w{3}) +(\d{1,2}) (\d{2}:\d{2}:\d{2}) (\d{4})$/.exec(value);
  if (!fields) return null;
  const [, weekday, month, day, clock, year] = fields;
  const stamp = `${weekday}, ${day.padStart(2, '0')} ${month} ${year} ${clock} GMT`;
  const time = Date.parse(stamp);
  return Number.isFinite(time) && new Date(time).toUTCString() === stamp ? { time, stamp } : null;
}

function observations(stdout, selected, parseTime) {
  const full = selected === null;
  const times = new Map();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const row = /^\s*(\d+)(?:\s+(.*))?$/.exec(line);
    if (!row) return UNKNOWN;
    const pid = Number(row[1]);
    if (!full && !selected.has(pid)) continue;
    const next = parseTime(row[2]?.trim() ?? '');
    const previous = times.get(pid);
    const conflicting = times.has(pid) && previous?.stamp !== next?.stamp;
    if (full && (pid > 0x7fff_ffff || !next || conflicting)) return UNKNOWN;
    if (pid === 0) continue;
    times.set(pid, conflicting ? null : next);
  }
  for (const [pid, start] of times) times.set(pid, start?.time ?? null);
  return markStoredProcessStartProbe((pid) => times.get(pid) ?? null);
}

function readProcessStarts(selected, windows, args, run) {
  try {
    const result = run(windows ? 'powershell.exe' : 'ps', args, {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: PROCESS_START_PROBE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: OUTPUT_LIMIT,
      // POSIX lstart has no zone. Fix the subprocess locale and zone before parsing it.
      ...(windows ? {} : { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' } }),
    });
    const stdout = result?.stdout;
    if (result?.error || result?.status !== 0 || typeof stdout !== 'string'
        || Buffer.byteLength(stdout) >= OUTPUT_LIMIT || (stdout && !stdout.endsWith('\n'))) {
      return UNKNOWN;
    }
    return observations(stdout, selected, windows ? windowsTime : posixTime);
  } catch {
    return UNKNOWN;
  }
}

export function prepareProcessStartSample(pids, { platform = process.platform, run = spawnSync } = {}) {
  const selected = boundedPids(pids);
  if (!selected.size) return null;
  const list = [...selected].join(',');
  const windows = platform === 'win32';
  return () => readProcessStarts(selected, windows, windows ? windowsArgs(list) : [...PS_FIELDS, '-p', list], run);
}

export function sampleProcessStarts(pids, options) {
  return prepareProcessStartSample(pids, options)?.() ?? UNKNOWN;
}

export function sampleProcessStartListing({ platform = process.platform, run = spawnSync } = {}) {
  const windows = platform === 'win32';
  return readProcessStarts(null, windows, windows ? windowsListingArgs() : ['-e', ...PS_FIELDS], run);
}
