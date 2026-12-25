/** OW-149 D4 exercises the generated listing with both Windows sources under controlled errors. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { PROCESS_START_TOLERANCE_MS, processIdentity } from '../src/home/lib/process-identity.mjs';
import { sampleProcessStartListing } from '../src/home/lib/process-start-snapshot.mjs';

const windows = { skip: process.platform === 'win32' ? false : 'The listing script uses Windows PowerShell.' };
const oldStamp = '2026-07-01T10:20:30.0000000Z';
const newStamp = '2026-07-01T10:20:40.0000000Z';
const windowsLine = (id, stamp) => `${id} ${stamp}\r\n`;
const cimCall = 'cim Win32_Process ProcessId,CreationDate Stop\r\n';
const fallbackCall = 'process Stop\r\n';

const stubs = `
$oldStart = [datetime]::SpecifyKind([datetime]::Parse('2026-07-01T10:20:30'), 'Utc')
$newStart = $oldStart.AddSeconds(10)
function Get-CimInstance {
  [CmdletBinding()]
  param([string]$ClassName, [string[]]$Property)
  [Console]::Error.WriteLine(('cim {0} {1} {2}' -f $ClassName, ($Property -join ','), $PSBoundParameters['ErrorAction']))
  switch ($case) {
    'sparse' {
      [pscustomobject]@{ ProcessId = 41; CreationDate = $oldStart }
      [pscustomobject]@{ ProcessId = 42; CreationDate = $null }
    }
    'empty' {}
    'terminating' { throw 'CIM denied' }
    'nonterminating' {
      Write-Error 'CIM denied'
      [pscustomobject]@{ ProcessId = 41; CreationDate = $oldStart }
    }
    'partial' {
      [pscustomobject]@{ ProcessId = 41; CreationDate = $oldStart }
      [pscustomobject]@{ ProcessId = 42; CreationDate = $oldStart }
      throw 'CIM interrupted'
    }
    'badFormat' {
      [pscustomobject]@{ ProcessId = 41; CreationDate = $oldStart }
      [pscustomobject]@{ ProcessId = 42; CreationDate = 'invalid' }
      throw 'CIM interrupted'
    }
    'conflict' {
      [pscustomobject]@{ ProcessId = 41; CreationDate = $oldStart }
      [pscustomobject]@{ ProcessId = 41; CreationDate = $oldStart.AddTicks(1) }
      throw 'CIM interrupted'
    }
    'overflow' {
      $row = [pscustomobject]@{ ProcessId = 2000000000; CreationDate = $oldStart }
      for ($i = 0; $i -lt 6394; $i++) { $row }
      throw 'CIM interrupted'
    }
    default { throw 'CIM denied' }
  }
}
function Get-Process {
  [CmdletBinding()]
  param()
  [Console]::Error.WriteLine(('process {0}' -f $PSBoundParameters['ErrorAction']))
  [pscustomobject]@{ Id = 42; StartTime = $newStart }
  if ($case -eq 'fallbackFailed') { throw 'Get-Process interrupted' }
  [pscustomobject]@{ Id = 43 }
  [pscustomobject]@{ Id = 44 } | Add-Member -MemberType ScriptProperty -Name StartTime -Value { throw 'access denied' } -PassThru
  [pscustomobject]@{ Id = 45; StartTime = $oldStart }
}
`;

test('Windows listing chooses one source and skips unreadable fallback starts', windows, () => {
  const fallbackRows = windowsLine(42, newStamp) + windowsLine(45, oldStamp);
  const cases = [
    { name: 'sparse', stdout: windowsLine(41, oldStamp), calls: cimCall },
    { name: 'empty', stdout: '', calls: cimCall },
    ...['terminating', 'nonterminating', 'partial'].map((name) => ({
      name, stdout: fallbackRows, calls: cimCall + fallbackCall,
    })),
  ];
  let result;
  const read = sampleProcessStartListing({ platform: 'win32', run(command, args, options) {
    // Keep an unexpected exit visible to Node while sharing startup among successful cases.
    const scripts = cases.map(({ name }) => `
      $case = '${name}'
      [Console]::WriteLine('case ${name}')
      & {
        ${args[3]}
      }
    `);
    result = spawnSync(command, [...args.slice(0, 3), [stubs, ...scripts].join('\n')], options);
    return { ...result, stdout: result.stdout?.split('case partial\r\n')[1] };
  } });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, cases.map(({ name, stdout }) => `case ${name}\r\n${stdout}`).join(''));
  assert.equal(result.stderr, cases.map(({ calls }) => calls).join(''));
  assert.equal(read(41), null);
  assert.equal(read(42), Date.parse(newStamp));
  assert.equal(read(45), Date.parse(oldStamp));
  for (const pid of [43, 44]) {
    assert.equal(processIdentity({
      status: { pid, process_started_at: Date.parse(oldStamp) }, kill: () => {}, probe: read,
    }), 'unverified');
  }
});

for (const [name, stdout, calls, pid] of [
  ['fallbackFailed', windowsLine(42, newStamp), cimCall + fallbackCall, 42],
  ['badFormat', '', cimCall, 41],
  ['conflict', '', cimCall, 41],
  ['overflow', '', cimCall, 2_000_000_000],
]) {
  test(`Windows listing invalidates ${name} with a nonzero shell exit`, windows, () => {
    let result;
    const read = sampleProcessStartListing({ platform: 'win32', run(command, args, options) {
      result = spawnSync(command, [...args.slice(0, 3), `${stubs}\n$case = '${name}'\n${args[3]}`], options);
      return result;
    } });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, stdout);
    assert.equal(result.stderr, calls);
    assert.equal(read(pid), null);
  });
}

test('a real Windows listing finds this process within the identity tolerance', windows, () => {
  const expected = Date.now() - process.uptime() * 1_000;
  const actual = sampleProcessStartListing()(process.pid);
  assert.ok(Number.isFinite(actual), `Missing start time for current PID ${process.pid}`);
  assert.ok(Math.abs(actual - expected) <= PROCESS_START_TOLERANCE_MS,
    `Observed ${actual}, expected a start within ${PROCESS_START_TOLERANCE_MS} ms of ${expected}`);
});
