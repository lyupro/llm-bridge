/** OW-149 D2 counts real dispatch points with a fresh process for each command. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { HEARTBEAT_FILE } from '../src/home/lib/heartbeat.mjs';
import { sampleProcessStartListing } from '../src/home/lib/process-start-snapshot.mjs';
import { isolatedNodeArgs, makeAccountProfile } from './account-root/launch.mjs';
import { makeTempTree } from './temp-tree.mjs';

const lib = new URL('../src/home/lib/', import.meta.url).href;
const recordedStart = Date.parse('2026-07-01T10:20:30.000Z');
const startText = process.platform === 'win32' ? '2026-07-01T10:20:30.0000000Z' : 'Wed Jul  1 10:20:30 2026';
const good = { status: 0, stdout: [42, 43, 44].map((pid) => `${pid} ${startText}\n`).join('') };

function command(check, input = {}) {
  const profile = makeAccountProfile();
  const source = `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { registerHooks, syncBuiltinESMExports } from 'node:module';
    const lib = ${JSON.stringify(lib)};
    const recordedStart = ${recordedStart};
    const input = ${JSON.stringify(input)};
    let starts = 0;
    let beforeResult = () => {};
    childProcess.spawnSync = () => {
      starts += 1;
      beforeResult();
      return input.result ?? ${JSON.stringify(good)};
    };
    syncBuiltinESMExports();
    const { processIdentity, ownerDeparture, markStoredProcessStartProbe } = await import(lib + 'process-identity.mjs');
    const { sealProcessStartListing } = await import(lib + 'process-start-listing.mjs');
    const signals = [];
    const kill = (...args) => signals.push(args);
    const judge = (pid, overrides = {}) => processIdentity({
      status: { pid, process_started_at: recordedStart }, kill, ...overrides,
    });
    await (${check.toString()})();
  `;
  const result = spawnSync(process.execPath, isolatedNodeArgs(profile, ['--input-type=module', '--eval', source]), {
    encoding: 'utf8', windowsHide: true, timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

test('one listing judges running, finished and owner records while checking each live signal', () => {
  command(() => {
    // The slot must already be spent when the command runner is entered.
    beforeResult = () => assert.equal(judge(44), 'unverified');
    assert.equal(judge(42), 'alive');
    assert.equal(judge(42, { status: { pid: 42, process_started_at: recordedStart + 10_000 } }), 'unverified');
    assert.equal(judge(43, {
      status: { pid: 43, state: 'finished', process_started_at: recordedStart - 10_000 }, finishedWorker: true,
    }), 'foreign');
    assert.equal(ownerDeparture({ pid: 44, processStartedAt: recordedStart + 10_000, kill }), 'unverified');
    assert.equal(ownerDeparture({ pid: 44, processStartedAt: recordedStart - 10_000, kill }), 'foreign');
    assert.equal(judge(45), 'unverified');
    assert.equal(judge(42, { kill: () => { throw Object.assign(new Error(), { code: 'ESRCH' }); } }), 'dead');
    assert.equal(starts, 1);
    assert.deepEqual(signals, [42, 44, 42, 43, 44, 44, 45].map((pid) => [pid, 0]));
  });
});

for (const [label, result] of [
  ['nonzero exit', { ...good, status: 1 }],
  ['timeout', { ...good, status: null, error: { code: 'ETIMEDOUT' } }],
  ['late success', good],
  ['overflow', { ...good, error: { code: 'ENOBUFS' } }],
  ['truncated row', { ...good, stdout: good.stdout + '99 partial' }],
  ['malformed row', { ...good, stdout: good.stdout + '99 invalid-time\n' }],
]) {
  test(`a ${label} is kept as unknown without retrying`, () => {
    command(() => {
      if (input.late) Object.defineProperty(performance, 'now', { value: () => starts * 10_001 });
      assert.equal(judge(42), 'unverified');
      assert.equal(judge(43), 'unverified');
      assert.equal(ownerDeparture({ pid: 44, processStartedAt: recordedStart, kill }), 'unverified');
      assert.equal(judge(42), 'unverified');
      assert.equal(starts, 1);
    }, { result, late: label === 'late success' });
  });
}

test('sealing an unused slot forecloses the listing', () => {
  command(() => {
    sealProcessStartListing();
    sealProcessStartListing();
    assert.equal(judge(42), 'unverified');
    assert.equal(starts, 0);
  });
});

test('sealing a spent slot retains what the listing found', () => {
  command(() => {
    assert.equal(judge(42), 'alive');
    sealProcessStartListing();
    assert.equal(judge(43), 'alive');
    assert.equal(judge(45), 'unverified');
    assert.equal(starts, 1);
  });
});

test('a separate installed copy shares both the listing and the stored-reader mark', () => {
  const installed = makeTempTree('installed-process-listing-');
  for (const file of ['process-identity.mjs', 'process-start-listing.mjs', 'process-start-snapshot.mjs', 'heartbeat.mjs']) {
    fs.copyFileSync(new URL(file, lib), path.join(installed, file));
  }
  const installedUrl = pathToFileURL(path.join(installed, 'process-identity.mjs')).href;
  command(async () => {
    const { processIdentity: installedJudge } = await import(input.installedUrl);
    assert.notEqual(installedJudge, processIdentity);
    const status = { pid: 43, process_started_at: recordedStart + 10_000 };
    assert.equal(judge(42), 'alive');
    assert.equal(installedJudge({ status: { pid: 43, process_started_at: recordedStart }, kill }), 'alive');
    const probe = markStoredProcessStartProbe(() => recordedStart);
    assert.equal(installedJudge({ status, kill, probe }), 'unverified');
    assert.equal(starts, 1);
  }, { installedUrl });
});

for (const entry of ['worker', 'launcher']) {
  test(`the ${entry} reaches its first judgement with the correct slot state`, () => {
    command(async () => {
      // Exercise runCodex's dispatch while replacing the branches at their first instruction.
      globalThis.entryJudge = judge;
      const hook = registerHooks({
        load(url, context, next) {
          if (url === lib + 'runner/' + input.entry + '.mjs') {
            return { shortCircuit: true, format: 'module', source: 'export const ' + input.entry + ' = () => globalThis.entryJudge(42);' };
          }
          return next(url, context);
        },
      });
      try {
        const { runCodex } = await import(lib + 'run-codex.mjs');
        const worker = input.entry === 'worker';
        assert.equal(await runCodex(worker ? ['--worker', 'fixture'] : []), worker ? 'unverified' : 'alive');
        assert.equal(starts, worker ? 0 : 1);
      } finally {
        hook.deregister();
      }
    }, { entry });
  });
}

test('absence, a fresh heartbeat and a pending handoff leave the default slot unused', () => {
  const runDir = makeTempTree('fresh-process-listing-');
  fs.writeFileSync(path.join(runDir, HEARTBEAT_FILE), 'progress\n', 'utf8');
  command(() => {
    const absent = () => { throw Object.assign(new Error(), { code: 'ESRCH' }); };
    assert.equal(judge(42, { kill: absent, runDir: input.runDir }), 'dead');
    assert.equal(judge(42, { runDir: input.runDir }), 'alive');
    assert.equal(judge(42, { status: { pid: 42, process_started_at: null } }), 'unverified');
    assert.equal(starts, 0);
    assert.equal(judge(42), 'alive');
    assert.equal(starts, 1);
  }, { runDir });
});

test('injections keep their live comparison and leave the default slot unused', () => {
  command(() => {
    const older = recordedStart - 10_000;
    let injectedStarts = 0;
    const commandRunner = () => {
      injectedStarts += 1;
      return { status: 0, stdout: new Date(older).toISOString() };
    };
    assert.equal(judge(42, { probe: () => older }), 'foreign');
    assert.equal(judge(42, { processStartProbe: () => older }), 'foreign');
    assert.equal(judge(42, { commandRunner }), 'foreign');
    assert.equal(ownerDeparture({ pid: 42, processStartedAt: recordedStart, kill, commandRunner }), 'foreign');
    assert.equal(injectedStarts, 2);
    assert.equal(starts, 0);
    assert.equal(judge(42), 'alive');
    assert.equal(starts, 1);
  });
});

test('one Windows command tries projected CIM before Get-Process and fits 5,000 maximum-width rows', (t) => {
  const first = 2_000_000_000;
  const stamp = '2026-07-01T10:20:30.0000000Z';
  const stdout = Array.from({ length: 5_000 }, (_, i) => `${first + i} ${stamp}\r\n`).join('');
  const run = t.mock.fn(() => ({ status: 0, stdout }));
  const read = sampleProcessStartListing({ platform: 'win32', run });
  assert.equal(run.mock.callCount(), 1);
  const [command, args, options] = run.mock.calls[0].arguments;
  assert.equal(command, 'powershell.exe');
  assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
  assert.equal(args[3].match(/Get-CimInstance Win32_Process/g).length, 1);
  assert.equal(args[3].match(/Get-Process -ErrorAction Stop/g).length, 1);
  assert.match(args[3], /Get-CimInstance Win32_Process -Property ProcessId,CreationDate -ErrorAction Stop[\s\S]+Get-Process/);
  assert.doesNotMatch(args[3], /-Filter/);
  assert.match(args[3], /ToUniversalTime\(\)/);
  assert.match(args[3], /ToString\('o', \[Globalization\.CultureInfo\]::InvariantCulture\)/);
  assert.equal(options.shell, false);
  assert.equal(options.timeout, 10_000);
  assert.equal(options.maxBuffer, 256 * 1024);
  assert.equal(Buffer.byteLength(stdout), 205_000);
  assert.equal(read(first), recordedStart);
  assert.equal(read(first + 4_999), recordedStart);
});

test('the Windows parser rejects a conflicting stamp, invalid PID or output at the cap', () => {
  const first = '42 2026-07-01T10:20:30.0000000Z\r\n';
  for (const stdout of [
    first + '42 2026-07-01T10:20:30.0000001Z\r\n',
    first + '2147483648 2026-07-01T10:20:30.0000000Z\r\n',
    first.padEnd(256 * 1024, '\n'),
  ]) {
    const read = sampleProcessStartListing({ platform: 'win32', run: () => ({ status: 0, stdout }) });
    assert.equal(read(42), null);
  }
  const read = sampleProcessStartListing({ platform: 'win32', run: () => ({ status: 0, stdout: first.repeat(2) }) });
  assert.equal(read(42), recordedStart);
});

test('the POSIX command selects the whole table in a fixed locale and zone', (t) => {
  const run = t.mock.fn(() => ({ status: 0, stdout: '   42 Wed Jul  1 10:20:30 2026\n' }));
  const read = sampleProcessStartListing({ platform: 'linux', run });
  assert.equal(run.mock.callCount(), 1);
  const [command, args, options] = run.mock.calls[0].arguments;
  assert.equal(command, 'ps');
  assert.deepEqual(args, ['-e', '-o', 'pid=', '-o', 'lstart=']);
  assert.equal(options.env.TZ, 'UTC0');
  assert.equal(options.env.LC_ALL, 'C');
  assert.equal(options.shell, false);
  assert.equal(read(42), recordedStart);
});
