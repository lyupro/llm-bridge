/** Verifies the one-call process start sampler and its fail-closed output handling. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sampleProcessStarts } from '../src/home/lib/process-start-snapshot.mjs';

const START = '2026-07-01T10:20:30.0000000Z';
const OTHER = '2026-07-02T10:20:30.0000000Z';
const listing = (stdout) => ({ status: 0, stdout, stderr: '' });

test('Windows uses one PowerShell with a numeric PID list and one grouped CIM fallback', (t) => {
  const run = t.mock.fn(() => listing(`12 ${START}\r\n34 ${OTHER}\r\n`));
  const startOf = sampleProcessStarts([12, 12, 34, '1; exit', -9], { platform: 'win32', run });
  assert.equal(run.mock.callCount(), 1);
  const [command, args, options] = run.mock.calls[0].arguments;
  assert.equal(command, 'powershell.exe');
  assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
  const script = args[3];
  assert.match(script, /^\$ids = @\(12,34\)/);
  assert.match(script, /Get-Process -Id \$ids[\s\S]*\$found\[\[int\]\$_\.Id\] = \$true/);
  assert.match(script, /\$unresolved = @\(\$ids \| Where-Object \{ -not \$found\.ContainsKey\(\$_\) \}\)/);
  assert.match(script, /if \(\$unresolved.Count\)[\s\S]*'ProcessId=' \+ \$_[\s\S]*-join ' OR '[\s\S]*Get-CimInstance Win32_Process -Filter \$filter/);
  assert.equal(script.match(/Get-CimInstance/g).length, 1);
  assert.equal(options.shell, false);
  assert.ok(Number.isFinite(options.timeout) && options.timeout > 0);
  assert.ok(Number.isFinite(options.maxBuffer) && options.maxBuffer > 0);
  assert.equal(startOf(12), Date.parse(START));
  assert.equal(startOf(34), Date.parse(OTHER));
});

for (const platform of ['linux', 'darwin']) {
  test(`${platform} requests only the distinct PIDs and parses lstart in UTC`, (t) => {
    const run = t.mock.fn(() => listing('   12 Wed Jul  1 10:20:30 2026\n   34 Thu Jul  2 10:20:30 2026\n'));
    const startOf = sampleProcessStarts([12, 12, 34], { platform, run });
    assert.equal(run.mock.callCount(), 1);
    const [command, args, options] = run.mock.calls[0].arguments;
    assert.equal(command, 'ps');
    assert.deepEqual(args, ['-o', 'pid=', '-o', 'lstart=', '-p', '12,34']);
    assert.equal(options.env.TZ, 'UTC0');
    assert.equal(options.env.LC_ALL, 'C');
    assert.equal(options.shell, false);
    assert.equal(startOf(12), Date.parse(START));
    assert.equal(startOf(34), Date.parse(OTHER));
  });
}

test('missing, malformed and conflicting rows leave only attributable PIDs unknown', (t) => {
  const run = t.mock.fn(() => listing([
    `12 ${START}`, `12 ${START}`, `34 ${START}`, `34 ${OTHER}`, `34 ${OTHER}`,
    '56 access denied', `56 ${START}`, '78', '90 2026-02-31T10:20:30.0000000Z',
    `100 ${START}`, '100 2026-07-01T10:20:30.0000001Z', `999 ${OTHER}`, '',
  ].join('\n')));
  const startOf = sampleProcessStarts([12, 34, 56, 78, 90, 100, 101], { platform: 'win32', run });
  assert.equal(startOf(12), Date.parse(START));
  for (const pid of [34, 56, 78, 90, 100, 101, 999]) assert.equal(startOf(pid), null, String(pid));
  assert.equal(run.mock.callCount(), 1);
});

test('invalid POSIX dates cannot become start observations by normalization', () => {
  const run = () => listing('12 Wed Feb 31 10:20:30 2026\n34 Wed Jul  1 24:00:00 2026\n');
  const startOf = sampleProcessStarts([12, 34], { platform: 'linux', run });
  assert.equal(startOf(12), null);
  assert.equal(startOf(34), null);
});

const partial = `12 ${START}\n`;
for (const [label, result] of [
  ['nonzero exit', { ...listing(partial), status: 1 }],
  ['timeout', { ...listing(partial), status: null, error: Object.assign(new Error(), { code: 'ETIMEDOUT' }) }],
  ['permission error', { ...listing(partial), error: Object.assign(new Error(), { code: 'EACCES' }) }],
  ['overflow error', { ...listing(partial), error: Object.assign(new Error(), { code: 'ENOBUFS' }) }],
  ['overlarge output', listing(partial + '\n'.repeat(256 * 1024))],
  ['incomplete final row', listing(partial + '34 2026-07')],
  ['unattributable malformed row', listing(partial + 'unexpected text\n')],
  ['missing output', { status: 0 }],
  ['missing result', undefined],
]) {
  test(`${label} discards partial observations without retrying`, (t) => {
    const run = t.mock.fn(() => result);
    const startOf = sampleProcessStarts([12, 34], { platform: 'win32', run });
    assert.equal(startOf(12), null);
    assert.equal(startOf(34), null);
    assert.equal(startOf(12), null);
    assert.equal(run.mock.callCount(), 1);
  });
}

test('an empty or invalid PID list launches nothing', (t) => {
  const run = t.mock.fn();
  for (const pids of [[], [0, -3, 0x80000000, NaN, '12', 1.5]]) {
    assert.equal(sampleProcessStarts(pids, { run })(12), null);
  }
  assert.equal(run.mock.callCount(), 0);
});

test('a thrown runner error is unknown and never retried', (t) => {
  const run = t.mock.fn(() => { throw new Error('inaccessible'); });
  const startOf = sampleProcessStarts([12], { platform: 'linux', run });
  assert.equal(startOf(12), null);
  assert.equal(startOf(12), null);
  assert.equal(run.mock.callCount(), 1);
});

for (const platform of ['win32', 'linux']) {
  test(`${platform} bounds an oversized PID list and leaves excess PIDs unknown`, (t) => {
    const pids = Array.from({ length: 4_000 }, (_, i) => 2_000_000_000 + i);
    const [first, last] = [pids[0], pids.at(-1)];
    const time = platform === 'win32' ? START : 'Wed Jul  1 10:20:30 2026';
    const run = t.mock.fn(() => listing(`${first} ${time}\n${last} ${time}\n`));
    const startOf = sampleProcessStarts(pids, { platform, run });
    const args = run.mock.calls[0].arguments[1].join(' ');
    assert.ok(args.length < 24_000);
    assert.ok(args.includes(String(first)));
    assert.ok(!args.includes(String(last)));
    assert.equal(startOf(first), Date.parse(START));
    assert.equal(startOf(last), null);
    assert.equal(run.mock.callCount(), 1);
  });
}
