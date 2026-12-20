# OW-098 D59: Run one private Windows job operation within an absolute deadline.
param([long]$Deadline)

if ("$($ExecutionContext.SessionState.LanguageMode)" -ne 'FullLanguage') { exit 78 }
$entry = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$ErrorActionPreference = 'Stop'
$encoding = [Text.UTF8Encoding]::new($false, $true)
$output = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), $encoding)
$output.NewLine = "`n"
$output.AutoFlush = $true
$self = [Diagnostics.Process]::GetCurrentProcess()
$compiler = $null
$dll = $null

function Remaining {
    $left = $Deadline - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if ($left -le 0) { exit 124 }
    if ($left -gt 30000) { throw 'Helper deadline exceeds 30 seconds' }
    return [int]$left
}

function Exact-Fields($value, [string[]]$names) {
    if ($value -isnot [PSCustomObject]) { return $false }
    $actual = @($value.PSObject.Properties.Name)
    if ($actual.Count -ne $names.Count) { return $false }
    foreach ($name in $names) {
        if ($actual -cnotcontains $name) { return $false }
    }
    return $true
}

try {
    $reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), $encoding, $false)
    $pending = $reader.ReadLineAsync()
    if (-not $pending.Wait((Remaining))) { exit 124 }
    $line = $pending.Result
    if ($null -eq $line -or $line.Length -gt 1024) { throw 'Invalid request frame' }
    $request = ConvertFrom-Json -InputObject $line
    $keys = @('version', 'mode', 'challenge', 'worker')
    if ($request.mode -ceq 'settle') { $keys += @('handle', 'graceMs') }
    if (-not (Exact-Fields $request $keys) -or $request.version -isnot [int] -or $request.version -ne 1 -or
        $request.mode -cnotin @('setup', 'settle') -or $request.challenge -isnot [string] -or
        $request.challenge -cnotmatch '\A[a-f0-9]{64}\z' -or
        -not (Exact-Fields $request.worker @('pid', 'created')) -or
        $request.worker.pid -isnot [int] -or $request.worker.pid -le 0 -or
        $request.worker.created -isnot [string] -or $request.worker.created -cnotmatch '\A[1-9][0-9]{0,18}\z') {
        throw 'Invalid request'
    }
    if ($request.mode -ceq 'settle' -and ($request.handle -isnot [string] -or
        $request.handle -cnotmatch '\A[1-9][0-9]{0,18}\z' -or $request.graceMs -isnot [int] -or
        $request.graceMs -lt 0 -or $request.graceMs -gt 10000)) { throw 'Invalid settle parameters' }

    $clock = [Diagnostics.Stopwatch]::StartNew()
    $source = Join-Path $PSScriptRoot 'windows-job-native.cs'
    $dll = Join-Path ([IO.Path]::GetTempPath()) ("D59-{0}.dll" -f [Guid]::NewGuid().ToString('N'))
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = Join-Path ([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) 'csc.exe'
    $start.Arguments = '/nologo /target:library /optimize+ /out:"{0}" "{1}"' -f $dll, $source
    $start.CreateNoWindow = $true
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $compiler = [Diagnostics.Process]::Start($start)
    $diagnostics = $compiler.StandardOutput.ReadToEndAsync()
    $errors = $compiler.StandardError.ReadToEndAsync()
    if (-not $compiler.WaitForExit((Remaining))) { exit 124 }
    if ($compiler.ExitCode -ne 0) { throw "Native compilation failed. $($diagnostics.Result) $($errors.Result)" }
    $null = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($dll))
    $compilerCpu = $compiler.TotalProcessorTime.TotalMilliseconds
    $compileMs = $clock.Elapsed.TotalMilliseconds

    $null = Remaining
    $clock.Restart()
    $worker = $request.worker
    $helper = [D59.WorkerJob]::HelperIdentity()
    if ($request.mode -ceq 'setup') {
        $result = [D59.WorkerJob]::Setup($worker.pid, $worker.created)
    } else {
        # Leave time for serialization and close so a bounded negative reply can still be received.
        $result = [D59.WorkerJob]::Settle($worker.pid, $worker.created, [long]$request.handle, $request.graceMs, $Deadline - 180)
    }
    $nativeMs = $clock.Elapsed.TotalMilliseconds
    $self.Refresh()
    $null = Remaining
    $reply = @{
        version = 1; mode = $request.mode; challenge = $request.challenge
        worker = $worker; helper = $helper; result = $result
        metrics = @{
            startupMs = [Math]::Max(0, $entry - ([DateTimeOffset]$self.StartTime).ToUnixTimeMilliseconds())
            compileMs = $compileMs; nativeMs = $nativeMs
            cpuMs = $self.TotalProcessorTime.TotalMilliseconds
            compilerCpuMs = $compilerCpu
            peakBytes = $self.PeakWorkingSet64; processStarts = 2
        }
    }
    $output.WriteLine((ConvertTo-Json -InputObject $reply -Depth 10 -Compress))
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 65
} finally {
    if ($null -ne $compiler) {
        if (-not $compiler.HasExited) { $compiler.Kill() }
        $compiler.Dispose()
    }
    if ($dll -and [IO.File]::Exists($dll)) { [IO.File]::Delete($dll) }
    $self.Dispose()
    $output.Dispose()
}
