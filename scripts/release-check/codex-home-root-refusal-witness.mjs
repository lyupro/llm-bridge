/** Builds the Plan_86 D4 witness that reports the Windows result of an in-place edit. */
import { createHash } from 'node:crypto';

const script = String.raw`
$ErrorActionPreference = 'Stop'
$request = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($requestBase64)))
$operation = 'check-cwd'
$code = 0
$name = 'ERROR_SUCCESS'
$status = 0
$stream = $null
try {
    if ([Environment]::CurrentDirectory -cne $request.cwd) { throw 'Unexpected witness cwd' }
    $target = [IO.Path]::Combine($request.cwd, $request.fileName)
    $operation = 'read-seed'
    if ([Convert]::ToBase64String([IO.File]::ReadAllBytes($target)) -cne $request.seed) { throw 'Unexpected witness seed' }
    $replacement = [Convert]::FromBase64String($request.replacement)
    $operation = 'open-for-write'
    $stream = [IO.File]::Open($target, [IO.FileMode]::Open, [IO.FileAccess]::Write, [IO.FileShare]::Read)
    $operation = 'write'
    $stream.Write($replacement, 0, $replacement.Length)
    $stream.Flush()
} catch {
    # PowerShell can wrap a .NET file exception. Only HRESULT_FROM_WIN32 carries a Win32 result.
    $failure = $_.Exception
    while ($null -ne $failure.InnerException) { $failure = $failure.InnerException }
    $result = $failure.HResult
    if (($result -shr 16) -eq -32761) {
        $code = $result -band 0xffff
        $name = if ($code -eq 5) { 'ERROR_ACCESS_DENIED' } else { 'WIN32_ERROR_' + $code }
        $status = if ($code -eq 5) { 5 } else { 1 }
    } else {
        $code = [BitConverter]::ToUInt32([BitConverter]::GetBytes([int]$result), 0)
        $name = 'HRESULT'
        $status = 1
    }
} finally {
    if ($null -ne $stream) { $stream.Dispose() }
}
$receipt = @{ operation = $operation; osCode = $code; osName = $name; nonce = $request.nonce; exitStatus = $status }
[Console]::WriteLine('CODEX_HOME_ROOT_WITNESS ' + (ConvertTo-Json -InputObject $receipt -Compress))
exit $status
`;

export const WITNESS_SHA256 = createHash('sha256').update(script, 'utf8').digest('hex');
export const RECEIPT_PREFIX = 'CODEX_HOME_ROOT_WITNESS ';

export function powerShellArgs(script) {
  return ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

export function witnessArgs({ cwd, fileName, seedHex, replacementHex, nonce }) {
  const request = {
    cwd, fileName, nonce,
    seed: Buffer.from(seedHex, 'hex').toString('base64'),
    replacement: Buffer.from(replacementHex, 'hex').toString('base64'),
  };
  const payload = Buffer.from(JSON.stringify(request), 'utf8').toString('base64');
  return powerShellArgs(`$requestBase64 = '${payload}'\n${script}`);
}
