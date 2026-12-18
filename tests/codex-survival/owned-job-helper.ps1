# OW-098 D57: Keep the private job alive only while its command pipe and absolute deadline permit.
param(
    [Parameter(Mandatory = $true)][long]$Deadline,
    [Parameter(Mandatory = $true)][string]$Mode
)

$ErrorActionPreference = 'Stop'
if ("$($ExecutionContext.SessionState.LanguageMode)" -ne 'FullLanguage') { exit 78 }

$output = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), [Text.UTF8Encoding]::new($false))
$output.AutoFlush = $true
function Send-Frame($frame) {
    $output.WriteLine((ConvertTo-Json -InputObject $frame -Compress -Depth 6))
}

$job = $null
$failure = $null
try {
    if ($Mode -cnotin @('owner', 'observer')) { throw 'Invalid helper mode' }
    if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) {
        throw 'Windows PowerShell 5.1 is required'
    }
    # Keep compiler startup within the same absolute budget as the command loop.
    $compiler = [PowerShell]::Create()
    $null = $compiler.AddCommand('Add-Type')
    $sources = @('owned-job-native.cs', 'owned-job-trace.cs') | ForEach-Object { Join-Path $PSScriptRoot $_ }
    $null = $compiler.AddParameter('Path', [string[]]$sources)
    $null = $compiler.AddParameter('ErrorAction', 'Stop')
    $remaining = $Deadline - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if ($remaining -le 0) { exit 124 }
    if ($remaining -gt [int]::MaxValue) { throw 'Absolute deadline is too far in the future' }
    $compiling = $compiler.BeginInvoke()
    if (-not $compiling.AsyncWaitHandle.WaitOne([int]$remaining)) {
        try { Send-Frame @{ reason = 'absolute deadline expired during Add-Type' } }
        finally { [Diagnostics.Process]::GetCurrentProcess().Kill() }
    }
    $null = $compiler.EndInvoke($compiling)
    $compiler.Dispose()
    $wire = [D57.Wire]::new($Deadline)
    if ($Mode -ceq 'owner') { $job = [D57.OwnedJob]::new() }
    Send-Frame @{ ready = $true; process = [D57.OwnedJob]::Observe($PID); compilerStarts = 1 }
    $state = 'new'
    $previous = 0
    while ($true) {
        $line = $wire.Next()
        if ($line.TrimStart() -cnotmatch '^\{') { throw 'Expected a JSON command object' }
        $request = ConvertFrom-Json -InputObject $line
        if ($request -isnot [PSCustomObject] -or ($request.id -isnot [int] -and $request.id -isnot [long]) -or
            $request.id -ne ($previous + 1)) {
            throw 'Invalid command sequence number'
        }
        $previous = $request.id
        if ($request.cmd -isnot [string]) { throw 'Invalid command name' }
        $result = $null
        switch -CaseSensitive ($request.cmd) {
            'start' {
                if ($Mode -cne 'owner' -or $state -cne 'new') { throw 'start out of order' }
                if ($request.executable -isnot [string] -or $request.cwd -isnot [string] -or
                    $request.executable -cnotmatch '^[A-Za-z]:[\\/]' -or $request.cwd -cnotmatch '^[A-Za-z]:[\\/]' -or
                    $request.argv -isnot [array]) { throw 'Invalid worker launch parameters' }
                foreach ($argument in $request.argv) {
                    if ($argument -isnot [string]) { throw 'Worker argument must be a string' }
                }
                $result = $job.Start($request.executable, [string[]]$request.argv, $request.cwd)
                $state = 'created'
            }
            'resume' {
                if ($state -cne 'created') { throw 'resume out of order' }
                $job.Resume()
                $state = 'running'
            }
            'list' {
                if ($state -cnotin @('created', 'running', 'killed')) { throw 'list out of order' }
                $result = $job.Members()
            }
            'trace' {
                if ($Mode -cne 'owner' -or $state -cnotin @('created', 'running', 'killed')) {
                    throw 'trace out of order'
                }
                $result = $job.Trace()
            }
            'pipes' {
                if ($Mode -cne 'owner' -or $state -cnotin @('created', 'running', 'killed')) {
                    throw 'pipes out of order'
                }
                $result = $job.Pipes()
            }
            'kill' {
                if ($state -cnotin @('created', 'running')) { throw 'kill out of order' }
                $job.KillWorker()
                $state = 'killed'
            }
            'observe' {
                if ($Mode -cne 'observer') { throw 'observe out of order' }
                if ($request.pids -isnot [array] -or $request.pids.Length -gt 32) { throw 'Invalid observation batch' }
                $result = @(foreach ($target in $request.pids) {
                    if (($target -isnot [int] -and $target -isnot [long]) -or $target -le 0 -or
                        $target -gt [int]::MaxValue) { throw 'Invalid observation PID' }
                    [D57.OwnedJob]::Observe($target)
                })
            }
            'close' {
                if ($null -ne $job) { $job.CloseJob() }
                $wire.MarkClosed()
                $state = 'closed'
            }
            default { throw 'Unknown command' }
        }
        Send-Frame @{ id = $previous; result = $result }
        if ($state -ceq 'closed') {
            # Keep the ACK readable before exit. The client closes stdin once it receives it.
            $null = $wire.Next()
            throw 'Command after close'
        }
    }
} catch {
    $failure = $_.Exception.Message
} finally {
    if ($null -ne $job) { $job.Dispose() }
}
Send-Frame @{ reason = $failure }
exit 65
