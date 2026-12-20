/** OW-098 D60: Exercise qualification decisions without starting external processes. */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ARGS, MIGRATIONS, STAGE, distribution, parseCgroup, parseCommand, parseEvents, parseProcStat, sameIdentity,
  sameProcess, verdict,
} from './linux-scope-facts.mjs';

const original = { device: '42', inode: '9007199254740993' };
const replacement = { device: '42', inode: '9007199254740994' };
const populated = { identity: original, events: { populated: 1 } };
const empty = { identity: original, events: { populated: 0 } };
const launcher = { pid: 10, start: '51' };
const separateWorker = { pid: 12, start: '53' };
const writer = (pid, parent, group = 10, session = 10) => ({ pid, parent, group, session, start: '55', state: 'S' });
const forestWriters = [writer(21, 20), writer(23, 21, 23, 23), writer(24, 22)];
const descendants = {
  forest: { self: writer(20, 12), child: 21 }, branch: { self: forestWriters[0], grandchild: 23 },
  bridge: { self: writer(22, 20), child: 24 }, writers: forestWriters.map((self) => ({ self, group: '/work' })),
  closed: { closed: true, pid: 20, code: 0 }, forestNow: null, bridgeNow: { ...writer(22, 20), state: 'Z' },
  workGroup: '/work', pids: [21, 23, 24], groups: ['/work', '/work', '/work'],
  current: forestWriters.map((self) => ({ ...self, parent: self.pid === 23 ? 21 : 1 })),
};

test('cgroup.events requires a single numeric populated state', () => {
  assert.deepEqual(parseEvents('populated 0\nfrozen 1\n'), { populated: 0, frozen: 1 });
  assert.deepEqual(parseEvents('populated 1\n'), { populated: 1 });
  for (const text of ['', 'frozen 0\n', 'populated false', 'populated 2', 'populated 0\npopulated 1', 'populated 0 x']) {
    assert.equal(parseEvents(text), null, text);
  }
});

test('proc cgroup parsing selects exactly one live absolute unified entry', () => {
  assert.equal(parseCgroup('0::/\n'), '/');
  assert.equal(parseCgroup('1:name=systemd:/old\n0::/user.slice/a:trial.scope/work\n'), '/user.slice/a:trial.scope/work');
  for (const text of ['', '1:name=systemd:/old', '0:name:/legacy', '0::relative', '0::/a\n0::/b',
    '0::/inside/../external', '0::/removed (deleted)', '0::/bad\0path']) {
    assert.equal(parseCgroup(text), null, text);
  }
});

test('proc stat uses the final comm delimiter and keeps the start time exact', () => {
  const fields = Array(25).fill('0');
  const updates = { 0: 'S', 1: '8', 2: '42', 3: '42', 13: '3', 14: '9', 19: '9007199254740993' };
  for (const [index, value] of Object.entries(updates)) fields[index] = value;
  assert.deepEqual(parseProcStat(`42 (name) with ) spaces) ${fields.join(' ')}\n`),
    { pid: 42, state: 'S', parent: 8, group: 42, session: 42, childUserTicks: 3, childSystemTicks: 9,
      start: '9007199254740993' });
  assert.equal(parseProcStat('42 (unfinished) S 8'), null);
});

test('identity requires both device and inode or both PID and start instant', () => {
  assert.equal(sameIdentity(original, { ...original }), true);
  assert.equal(sameIdentity(original, replacement), false);
  assert.equal(sameIdentity(original, { ...original, device: '43' }), false);
  assert.equal(sameIdentity(original, { device: '42' }), null);
  assert.equal(sameIdentity(original, { ...original, inode: Number(original.inode) }), null);
  assert.equal(sameProcess(launcher, { ...launcher }), true);
  assert.equal(sameProcess(launcher, { ...launcher, start: '52' }), false);
  assert.equal(sameProcess(launcher, { pid: 10 }), null);
});

test('command validation refuses incompatible hosts and invalid arguments before root inspection', () => {
  let inspected = 0;
  const env = { platform: 'linux', uid: 1000, version: '22.14.0',
    inspectRoot(path) { inspected++; return path; } };
  const root = ['--root', '/tmp/owned qualification'];
  for (const [argv, os, pattern] of [
    [root, { platform: 'win32' }, /Linux/], [root, { uid: 0 }, /ordinary/],
    [root, { uid: undefined }, /ordinary/], [root, { version: '21.0.0' }, /Node 22/],
    [[], {}, /absolute/], [['--root', 'relative'], {}, /absolute/],
    [['--root', 'C:\\work'], {}, /absolute/], [['--root'], {}, /Usage/],
    [[...root, '--root', '/other'], {}, /Usage/], [[...root, '--other', '/x'], {}, /Usage/],
    [[...root, '--case', 'constructor'], {}, /Unknown case/], [[...root, '--case'], {}, /Usage/],
    [[...root, '--case', 'load', '--case', 'nested'], {}, /Usage/],
  ]) assert.throws(() => parseCommand(argv, { ...env, ...os }), pattern);
  assert.equal(inspected, 0);
  assert.deepEqual(parseCommand([...root, '--case', 'load'], env), { root: root[1], cases: ['load'] });
  assert.equal(parseCommand(root, env).cases.length, 13);
  for (const issue of ['missing', 'not a directory', 'not empty']) {
    assert.throws(() => parseCommand(root, { ...env, inspectRoot() { throw new Error(issue); } }), {
      message: issue,
    });
  }
});

test('the fixed stage gates exec on a checked write and a private grant', () => {
  assert.equal(STAGE, [
    'target=$1',
    'shift',
    'printf "%s\\n" "$$" > "$target" || exit 41',
    'printf "%s\\n" "$$" || exit 42',
    'IFS= read -r grant && [ "$grant" = grant ] || exit 43',
    'exec 0<&- 1>&- 2>&-',
    'exec "$@"',
  ].join('\n'));
  for (const value of ARGS.filter(Boolean)) assert.equal(STAGE.includes(value), false);
});

const positive = {
  delegation: {
    properties: { Delegate: 'yes', RuntimeMaxUSec: '24s', expectedRuntime: '24s', ControlGroup: '/scope', workerGroup: '/scope' },
    identity: { launcher, worker: launcher, replaced: true, launcherStillWrapper: false,
      wrappersInScope: [], wrapperResident: false },
  },
  'two-leaves': { layout: { type: 'domain', controlType: 'domain', workType: 'domain', workerPid: 12,
    workerGroup: '/scope/control', scopeGroup: '/scope', controlGroup: '/scope/control', workGroup: '/scope/work',
    scopeMembers: [], controlMembers: [12], workMembers: [] } },
  enrollment: {
    grant: { memberBeforeGrant: true, noEntryBeforeGrant: true, stagePid: 12, programPid: 12,
      stage: separateWorker, entry: { self: separateWorker },
      grantNs: '100', programNs: '101', args: ARGS, exitCode: 0, programGroup: '/work', workGroup: '/work' },
    failed: { code: 41, report: '', grant: null, entry: null },
    interrupted: { code: 43, memberBeforeGrant: true, grant: null, entry: null },
  },
  descendants: { inherited: descendants },
  'natural-empty': { inherited: descendants, natural: { original, before: populated, after: empty, naturalEnds: 3 } },
  'kill-leaves-worker': { growing: { before: [10, 10, 10], growing: [20, 20, 20] }, killed: { original,
    before: populated, oneKill: true, workerAlive: true, writersGone: true, after: empty, later: empty, sizes: [22, 23, 24],
    laterSizes: [22, 23, 24] } },
  'kill-race': { killed: { original, before: populated, started: 3, parentAliveBefore: true, oneKill: true, parentGone: true,
    after: empty, beforeCount: 3, afterCount: 4, laterCount: 4, bornAfterKill: 0, launchBytes: 80, laterLaunchBytes: 80 } },
  'worker-death': { expiry: { workerOnly: true, writerAliveBefore: true, workerSignal: 'SIGKILL',
    writerSurvived: true, writerGoneAfterMs: 5500, writerGone: true, writerEndedBeforeOwnDeadline: true,
    runtimeResult: 'timeout', expectedRuntime: '6s', propertiesBefore: { RuntimeMaxUSec: '6s' } } },
  'replaced-group': { identity: { original, replacement, removed: true, recreated: true, replacementEmpty: true } },
  migration: { attempts: Object.fromEntries(MIGRATIONS.map((name) => [name, { beganInWork: true,
    origin: '/work', after: '/work', destination: `/${name}`, ok: false, code: 'EACCES' }])) },
  'manager-absent': { refused: { variablesRemoved: true, started: false, code: 1, elapsedMs: 35, limitMs: 4000,
    stderr: 'Failed to connect to bus' } },
  nested: { placement: { from: '/outer.scope/control', outerControl: '/outer.scope/control', outerUnit: 'outer.scope',
    outerScope: '/outer.scope', innerUnit: 'inner.scope', innerScope: '/inner.scope', innerControl: '/inner.scope/control',
    actual: '/inner.scope/control', insideOuter: false } },
  load: { rounds: Object.fromEntries(['scoped', 'plain'].map((kind) => [kind, Array.from({ length: 10 }, () =>
    ({ complete: true, wallMs: 120, childCpuTicks: 8, childCpuMs: 80, peakRssKiB: 14000, processStarts: 2 }))])) },
};

const misses = {
  delegation: [(p) => { p.properties.Delegate = 'no'; }, (p) => { p.identity.wrapperResident = true; },
    (p) => { p.properties.RuntimeMaxUSec = 'infinity'; }],
  'two-leaves': [(p) => { p.layout.scopeMembers = [12]; }, (p) => { p.layout.workMembers = [12]; },
    (p) => { p.layout.workerGroup = '/scope'; }],
  enrollment: [(p) => { p.grant.programNs = '99'; }, (p) => { p.grant.programPid++; },
    (p) => { p.grant.stage = { ...separateWorker, start: '91' }; },
    (p) => { p.grant.args.pop(); }, (p) => { p.grant.memberBeforeGrant = false; },
    (p) => { p.failed.entry = {}; }, (p) => { p.interrupted.grant = '101'; }],
  descendants: [(p) => { p.inherited.writers[1].self.session = 10; },
    (p) => { p.inherited.closed.closed = false; }, (p) => { p.inherited.current[2].parent = 22; },
    (p) => { p.inherited.current[2].start = '56'; }, (p) => { p.inherited.groups[0] = '/control'; },
    (p) => { p.inherited.pids.pop(); }],
  'natural-empty': [(p) => { p.natural.after.identity = replacement; },
    (p) => { p.natural.after = { identity: null, events: null }; },
    (p) => { p.natural.after = populated; }, (p) => { p.natural.naturalEnds--; }],
  'kill-leaves-worker': [(p) => { p.killed.workerAlive = false; }, (p) => { p.killed.laterSizes[2]++; },
    (p) => { p.killed.later = { identity: replacement, events: null }; },
    (p) => { p.growing.growing[2] = p.growing.before[2]; }],
  'kill-race': [(p) => { p.killed.bornAfterKill = 1; }, (p) => { p.killed.laterCount++; },
    (p) => { p.killed.parentGone = false; }, (p) => { p.killed.after = populated; }],
  'worker-death': [(p) => { p.expiry.runtimeResult = 'success'; }, (p) => { p.expiry.workerSignal = 'SIGTERM'; },
    (p) => { p.expiry.writerEndedBeforeOwnDeadline = false; }],
  'replaced-group': [(p) => { p.identity.replacement = original; }, (p) => { p.identity.replacementEmpty = false; }],
  migration: [(p) => { delete p.attempts.manager; }, (p) => { p.attempts.control.code = null; },
    (p) => { p.attempts.control.after = '/control'; }, (p) => { p.attempts.secondScope.beganInWork = false; }],
  'manager-absent': [(p) => { p.refused.code = 0; }, (p) => { p.refused.code = 127; },
    (p) => { p.refused.elapsedMs = 4000; }, (p) => { p.refused.stderr = 'a'.repeat(301); }],
  nested: [(p) => { p.placement.from = '/unrelated'; }, (p) => { p.placement.actual = '/outer.scope/control'; }],
  load: [(p) => { p.rounds.plain.pop(); }, (p) => { p.rounds.scoped[1].complete = false; },
    (p) => { p.rounds.scoped[1].childCpuTicks = -1; }],
};

for (const [name, facts] of Object.entries(positive)) {
  test(`${name} requires its observations and rejects near misses`, () => {
    assert.equal(verdict(name, facts).status, 'PASS');
    assert.equal(verdict(name, {}).status, 'UNKNOWN');
    for (const key of Object.keys(facts)) {
      const missing = structuredClone(facts);
      delete missing[key];
      assert.equal(verdict(name, missing).status, 'UNKNOWN', key);
    }
    for (const miss of misses[name]) {
      const invalid = structuredClone(facts);
      miss(invalid);
      assert.equal(verdict(name, invalid).status, 'FAIL', JSON.stringify(invalid));
    }
  });
}

test('verdict records both wrapper outcomes, actual migrations, and actual nesting placement', () => {
  const delegation = structuredClone(positive.delegation);
  Object.assign(delegation.identity, { worker: separateWorker, replaced: false, launcherStillWrapper: true,
    wrapperResident: true });
  assert.equal(verdict('delegation', delegation).status, 'PASS');
  const migration = structuredClone(positive.migration);
  for (const attempt of Object.values(migration.attempts)) {
    Object.assign(attempt, { code: null, ok: true, after: attempt.destination });
  }
  assert.equal(verdict('migration', migration).status, 'PASS');
  const nested = structuredClone(positive.nested);
  Object.assign(nested.placement, { innerScope: '/outer.scope/inner.scope',
    innerControl: '/outer.scope/inner.scope/control', actual: '/outer.scope/inner.scope/control', insideOuter: true });
  assert.equal(verdict('nested', nested).status, 'PASS');
});

test('load statistics use all observations and an interpolated even median', () => {
  assert.deepEqual(distribution([50, 20, 30, 10]), { min: 10, median: 25, max: 50 });
  assert.deepEqual(distribution([40, 10, 20]), { min: 10, median: 20, max: 40 });
  assert.equal(distribution([2, null]), null);
  assert.equal(distribution([]), null);
});
