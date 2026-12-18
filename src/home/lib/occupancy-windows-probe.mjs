/** Collects the raw Windows facts that OW-098 D45 judges the occupancy store by. */
import { createHash } from 'node:crypto';
import { win32 } from 'node:path';
import { parseJsonText } from './json-file.mjs';
import { isWindowsDrivePath } from './occupancy-chain.mjs';
import { spawnCaptured } from './runner/codex-cmd.mjs';

const PATH_ENV = 'LLM_BRIDGE_OCCUPANCY_PATH';
const MAX_STDOUT_BYTES = 256 * 1024;
const RESTRICTED_LANGUAGE_STATUS = 78;

// D53: Avoid method calls and type literals so the guard can run in Constrained Language Mode.
// Accept facts only from FullLanguage because collection in restricted modes was never proven complete.
// D45 R4: Use the fully qualified Windows identity tool.
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
if ("$($ExecutionContext.SessionState.LanguageMode)" -ne 'FullLanguage') { exit ${RESTRICTED_LANGUAGE_STATUS} }
$requested = $env:LLM_BRIDGE_OCCUPANCY_PATH
$drive = '{0}:' -f $requested[0]
$root = "$drive\"
$foundItem = $false
$components = @(
  for ($entry = $requested; $entry; $entry = Split-Path -LiteralPath $entry) {
    try {
      $item = Get-Item -LiteralPath $entry -Force
    } catch {
      if ($foundItem -or $entry -eq $root -or $_.CategoryInfo.Category -ne 'ObjectNotFound') { throw }
      continue
    }
    $foundItem = $true
    @{
      path = $item.FullName
      attributes = $item.Attributes.value__
      sddl = (Get-Acl -LiteralPath $entry).Sddl
    }
    if ($entry -eq $root) { break }
  }
)

$identity = & "$env:SystemRoot\System32\whoami.exe" /user /fo csv /nh
if ($LASTEXITCODE -ne 0 -or $identity -notmatch ',"(S-1-[0-9-]+)"$') { throw 'User SID unavailable' }
$userSid = $Matches[1]
$disk = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID = '$drive'"
$profile = Get-CimInstance Win32_UserProfile -Filter "SID = '$userSid'"

$metadata = @('PSPath', 'PSParentPath', 'PSChildName', 'PSDrive', 'PSProvider')
$shellKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders'
$shellFolders = @{}
foreach ($property in (Get-ItemProperty -LiteralPath $shellKey).PSObject.Properties) {
  if ($property.Name -notin $metadata) { $shellFolders[$property.Name] = $property.Value }
}

$syncKey = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager'
$syncRoots = @(
  if (Test-Path -LiteralPath $syncKey) {
    foreach ($provider in Get-ChildItem -LiteralPath $syncKey) {
      $userRoots = Join-Path $provider.PSPath 'UserSyncRoots'
      if (Test-Path -LiteralPath $userRoots) {
        foreach ($property in (Get-ItemProperty -LiteralPath $userRoots).PSObject.Properties) {
          if ($property.Name -notin $metadata) { $property.Value }
        }
      }
    }
  }
)

$json = @{
  requested = $requested
  userSid = $userSid
  components = $components
  disk = @{ fileSystem = $disk.FileSystem; driveType = $disk.DriveType; volumeSerial = $disk.VolumeSerialNumber }
  shellFolders = $shellFolders
  syncRoots = $syncRoots
  profile = @{ roaming = $profile.RoamingConfigured; status = $profile.Status }
} | ConvertTo-Json -Depth 6 -Compress

# Encode non-ASCII UTF-16 units as JSON escapes to preserve paths across console code pages.
$ascii = foreach ($part in ($json -csplit '([^\x00-\x7f])')) {
  if ($part.Length -eq 1 -and ($part[0] -band 65535) -gt 127) {
    '\u{0:x4}' -f ($part[0] -band 65535)
  } else {
    $part
  }
}
-join $ascii
`;
const ENCODED_SCRIPT = Buffer.from(SCRIPT, 'utf16le').toString('base64');
export const WINDOWS_OCCUPANCY_PROBE_SCRIPT_DIGEST = createHash('sha256').update(SCRIPT, 'utf8').digest('hex');

function unverified(detail) {
  return { ok: false, reason: 'storage-unverified', detail };
}

function captureFailure(error) {
  if (error?.code === 'ETIMEDOUT') return unverified('timeout');
  if (error?.code === 'ENOBUFS') return unverified('stdout-too-large');
  return unverified('spawn-error');
}

export async function probeWindowsStorage(requestedPath, {
  capture = spawnCaptured, env = process.env, timeoutMs = 5_000,
} = {}) {
  if (!env.SystemRoot) return unverified('missing-system-root');
  if (!isWindowsDrivePath(env.SystemRoot)) return unverified('invalid-system-root');
  if (!isWindowsDrivePath(requestedPath)) return unverified('requested-path');
  const executable = win32.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let result;
  try {
    result = await capture(executable, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', ENCODED_SCRIPT,
    ], { windowsHide: true, timeout: timeoutMs, env: { ...env, [PATH_ENV]: requestedPath } });
  } catch (error) {
    return captureFailure(error);
  }
  if (result?.error) return captureFailure(result.error);
  if (!Number.isInteger(result?.status)) return unverified('spawn-error');
  if (result.status === RESTRICTED_LANGUAGE_STATUS) return unverified('restricted-language-mode');
  if (result.status !== 0) return unverified(`exit-${result.status}`);
  if (typeof result.stdout !== 'string') return unverified('malformed-output');
  if (Buffer.byteLength(result.stdout, 'utf8') > MAX_STDOUT_BYTES) return unverified('stdout-too-large');

  let facts;
  try {
    facts = parseJsonText('Windows probe stdout', result.stdout);
  } catch {
    return unverified('malformed-output');
  }
  if (!facts || typeof facts !== 'object' || Array.isArray(facts)) return unverified('malformed-output');
  if (facts.requested !== requestedPath) return unverified('requested-path');
  return { ok: true, facts };
}
