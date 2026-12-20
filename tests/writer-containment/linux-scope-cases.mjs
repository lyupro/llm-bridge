/** OW-098 D60: Collect the observations for each standalone qualification case. */
import { lstatSync, mkdirSync, readdirSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  distribution, MIGRATIONS, parseEvents, parseProcStat, processIsLive, sameIdentity, sameProcess,
} from './linux-scope-facts.mjs';
import {
  cgroupPath, getClockTicks, group, identify, members, nowNs, optional, pin, proc, publish, read, record, startFixture,
  systemctl, until,
} from './linux-scope-roles.mjs';

const WRITERS = ['child', 'grandchild', 'orphan'];
const FOREST = { role: 'forest', duration: 12_000 };
const size = (file) => optional(() => lstatSync(file).size) ?? 0;
const elapsed = (since) => Number(BigInt(nowNs()) - BigInt(since)) / 1e6;
const launchIdentity = (run) => parseProcStat(run.result.stdout.split('\n')[0]);
const live = (identity) => identity ? processIsLive(identity, proc(identity.pid)) : null;

function properties(result) {
  return Object.fromEntries(result.stdout.trim().split('\n').flatMap((line) => {
    const index = line.indexOf('=');
    return index > 0 ? [[line.slice(0, index), line.slice(index + 1)]] : [];
  }));
}

async function readProperties(dir, unit, facts, names) {
  const result = await systemctl(dir, ['show', ...names.map((name) => `--property=${name}`), unit]);
  (facts.commands ??= []).push(result);
  return properties(result);
}

async function start(ctx, label, options = {}, flags = {}) {
  const dir = join(ctx.dir, label);
  mkdirSync(dir, { mode: 0o700 });
  const config = { role: 'worker', dir, unit: `${ctx.prefix}${ctx.next()}.scope`, runtime: 24,
    plain: flags.plain === true, ...options };
  const run = startFixture(config, flags);
  const fixture = { ...run, config, dir, stopped: false };
  ctx.fixtures.push(fixture);
  await until(() => record(dir, 'ready') || run.result.closed, Boolean, 3_500, `${label} readiness`);
  fixture.ready = record(dir, 'ready');
  if (!fixture.ready) throw new Error(`${label} never became ready: ${run.result.stderr.trim() || run.result.error || run.result.code}`);
  return fixture;
}

async function stop(fixture) {
  if (!fixture.stopped) {
    fixture.stopped = true;
    publish(fixture.dir, 'stop', { atNs: nowNs() });
  }
  return until(() => fixture.result.closed, Boolean, 1_500, `${fixture.config.unit} to exit`);
}

const waitRecord = (dir, name) => until(() => record(dir, name), Boolean, 3_000, name);

async function withWork(fixture, callback) {
  const work = pin(fixture.ready.work, fixture.ready.workIdentity);
  try { return await callback(work); } finally { work.close(); }
}

async function forestEvidence(fixture, facts) {
  const { dir, ready } = fixture;
  const forest = await waitRecord(dir, 'forest');
  const branch = await waitRecord(dir, 'branch');
  const bridge = await waitRecord(dir, 'bridge');
  const closed = await waitRecord(dir, 'closed-granted');
  await until(() => !live(bridge.self) && !live(forest.self), Boolean, 1_000, 'forest and bridge exit');
  const writers = await Promise.all(WRITERS.map((name) => waitRecord(dir, `writer-${name}`)));
  const pids = members(ready.work);
  const current = writers.map(({ self }) => proc(self.pid));
  const groups = writers.map(({ self }) => group(self.pid));
  facts.inherited = {
    forest, branch, bridge, writers, current, groups, pids, closed, workGroup: ready.workGroup,
    forestNow: proc(forest.self.pid), bridgeNow: proc(bridge.self.pid),
  };
  return writers;
}

const cases = {
  async delegation(ctx, facts) {
    const run = await start(ctx, 'scope');
    const { worker, scopeGroup } = run.ready;
    const launcher = launchIdentity(run);
    const currentLauncher = launcher ? proc(launcher.pid) : null;
    const replaced = sameProcess(launcher, worker);
    const observed = [run.ready.scope, run.ready.control, run.ready.work].flatMap(members)
      .map((pid) => ({ self: proc(pid), command: optional(() => read(`/proc/${pid}/comm`))?.trim() ?? null }));
    const wrappersInScope = observed.filter(({ command }) => command === 'systemd-run');
    const launcherStillWrapper = replaced === null ? null : !replaced && live(launcher);
    facts.identity = { launcher, worker, replaced, currentLauncher, observed, wrappersInScope,
      launcherStillWrapper, monitor: proc(run.result.pid),
      wrapperResident: replaced === null ? null : wrappersInScope.length > 0 || launcherStillWrapper };
    const props = await readProperties(ctx.dir, run.config.unit, facts, ['Delegate', 'RuntimeMaxUSec', 'ControlGroup']);
    facts.properties = { ...props, expectedRuntime: `${run.config.runtime}s`, workerGroup: scopeGroup };
  },
  async 'two-leaves'(ctx, facts) {
    facts.layout = (await start(ctx, 'scope')).ready;
  },
  async enrollment(ctx, facts) {
    const run = await start(ctx, 'scope', { enrollment: true, payload: { role: 'args' } });
    for (const [mode, key] of [['failed', 'failed'], ['interrupted', 'interrupted'], ['granted', 'grant']]) {
      const handshake = await waitRecord(run.dir, `stage-${mode}`);
      const closed = await waitRecord(run.dir, `closed-${mode}`);
      const entry = record(run.dir, `entry-${mode}`);
      facts[key] = { ...handshake, entry, code: closed.code, report: closed.stdout };
      if (mode === 'granted' && entry) Object.assign(facts.grant, { programPid: entry.self.pid,
        programNs: entry.atNs, grantNs: handshake.grant, args: entry.args, exitCode: closed.code,
        programGroup: entry.group, workGroup: run.ready.workGroup });
    }
  },
  async descendants(ctx, facts) {
    const run = await start(ctx, 'scope', { payload: { ...FOREST, duration: 3_500 } });
    const writers = await forestEvidence(run, facts);
    await until(() => writers.every(({ self }) => live(self) === false), Boolean, 4_000, 'descendant cleanup');
  },
  async 'natural-empty'(ctx, facts) {
    const run = await start(ctx, 'scope', { payload: { ...FOREST, duration: 3_500 } });
    await withWork(run, async (work) => {
      const writers = await forestEvidence(run, facts);
      facts.natural = { original: run.ready.workIdentity, before: work.sample() };
      await sleep(Math.max(0, Math.max(...writers.map(({ end }) => end)) - Date.now()) + 100);
      const after = await until(work.sample, (sample) => sample.events?.populated === 0 ||
        sameIdentity(sample.identity, run.ready.workIdentity) !== true, 1_500, 'natural emptiness')
        .catch(() => work.sample());
      const endings = WRITERS.map((name) => record(run.dir, `natural-${name}`));
      Object.assign(facts.natural, { after, endings,
        naturalEnds: endings.filter((ending, i) => sameProcess(ending?.self, writers[i].self) === true).length });
    });
  },
  async 'kill-leaves-worker'(ctx, facts) {
    const run = await start(ctx, 'scope', { payload: FOREST });
    await withWork(run, async (work) => {
      const writers = await forestEvidence(run, facts);
      const sizes = () => WRITERS.map((name) => size(join(run.dir, `writer-${name}.log`)));
      const before = await until(sizes, (items) => items.every(Boolean));
      await sleep(120);
      facts.growing = { before, growing: sizes() };
      facts.killed = { before: work.sample(), original: run.ready.workIdentity, oneKill: false };
      work.kill();
      facts.killed.oneKill = true;
      const after = await until(work.sample, (sample) => sample.events?.populated === 0, 1_500, 'killed work to empty')
        .catch(() => work.sample());
      const stopped = sizes();
      await sleep(250);
      Object.assign(facts.killed, { after, later: work.sample(), workerAlive: live(run.ready.worker),
        writersGone: writers.every(({ self }) => live(self) === false), sizes: stopped, laterSizes: sizes() });
    });
  },
  async 'kill-race'(ctx, facts) {
    const run = await start(ctx, 'scope', { payload: { role: 'race', duration: 12_000 } });
    await withWork(run, async (work) => {
      const scan = () => readdirSync(run.dir).filter((file) => /^writer-race-\d+\.json$/.test(file))
        .map((file) => record(run.dir, file.slice(0, -5)));
      const logPath = join(run.dir, 'launch.log');
      const before = await until(scan, (items) => items.length >= 3, 3_000, 'racing children to start');
      const parent = await waitRecord(run.dir, 'entry-granted');
      facts.killed = { before: work.sample(), original: run.ready.workIdentity, started: before.length,
        beforeCount: before.length, parentAliveBefore: live(parent.self), oneKill: false };
      work.kill();
      const killReturned = nowNs();
      facts.killed.oneKill = true;
      await until(work.sample, (sample) => sample.events?.populated === 0, 1_500, 'racing work to empty')
        .catch(() => null);
      const after = scan();
      const launchBytes = size(logPath);
      await sleep(250);
      const later = scan();
      const births = later.filter(({ bornNs }) => BigInt(bornNs) > BigInt(killReturned));
      const lateLaunches = (optional(() => read(logPath)) ?? '').trim().split('\n').filter(Boolean)
        .filter((line) => BigInt(line.split(' ')[0]) > BigInt(killReturned));
      Object.assign(facts.killed, { killReturned, after: work.sample(), parentGone: live(parent.self) === false,
        afterCount: after.length, laterCount: later.length, bornAfterKill: births.length + lateLaunches.length,
        births, lateLaunches, launchBytes, laterLaunchBytes: size(logPath) });
    });
  },
  async 'worker-death'(ctx, facts) {
    const run = await start(ctx, 'scope', { runtime: 6, payload: { role: 'pulse', name: 'death', duration: 14_000 } });
    const writer = await waitRecord(run.dir, 'writer-death');
    const { ready } = run;
    const bytesBefore = await until(() => size(join(run.dir, 'writer-death.log')));
    const props = await readProperties(ctx.dir, run.config.unit, facts, ['ActiveEnterTimestampMonotonic', 'RuntimeMaxUSec']);
    const before = members(ready.control);
    const subgroups = readdirSync(ready.control, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    const expiry = facts.expiry = { writer, worker: ready.worker, before, bytesBefore, propertiesBefore: props,
      expectedRuntime: `${run.config.runtime}s`,
      workerOnly: subgroups.length === 0 && before.length === 1 && before[0] === ready.worker.pid && live(ready.worker),
      writerAliveBefore: live(writer.self) && group(writer.self.pid) === ready.workGroup };
    if (!expiry.workerOnly || !expiry.writerAliveBefore) return;
    let killedAt;
    const control = pin(ready.control, ready.controlIdentity);
    try {
      control.kill();
      killedAt = nowNs();
      expiry.killedAt = killedAt;
    } finally { control.close(); }
    await until(() => live(ready.worker) === false, Boolean, 1_500, 'only worker to exit');
    expiry.workerSignal = 'SIGKILL';
    const watch = () => ({ atNs: nowNs(), alive: live(writer.self),
      bytes: size(join(run.dir, 'writer-death.log')) });
    expiry.writerSamples = [watch()];
    await until(() => {
      const sample = watch();
      expiry.writerSamples.push(sample);
      return sample;
    }, (sample) => sample.alive === false, 8_000, 'writer expiry').catch((error) => { expiry.waitError = error.message; });
    const last = expiry.writerSamples.at(-1);
    expiry.writerSurvived = expiry.writerSamples.some(({ alive }) => alive);
    expiry.writerGone = last.alive === false;
    expiry.writerGoneAfterMs = Number(BigInt(last.atNs) - BigInt(killedAt)) / 1e6;
    expiry.writerEndedBeforeOwnDeadline = Date.now() < writer.end && !record(run.dir, 'natural-death');
    const after = await readProperties(ctx.dir, run.config.unit, facts, ['Result', 'ActiveState', 'SubState']);
    expiry.runtimeResult = after.Result ?? null;
    if (after.ActiveState === 'failed') {
      (facts.commands ??= []).push(await systemctl(ctx.dir, ['reset-failed', run.config.unit]));
    }
  },
  async 'replaced-group'(ctx, facts) {
    const run = await start(ctx, 'scope');
    const { work, workIdentity } = run.ready;
    await withWork(run, (original) => {
      facts.identity = { original: workIdentity, before: original.sample(), removed: false, recreated: false };
      rmdirSync(work);
      facts.identity.removed = identify(work) === null;
      mkdirSync(work);
      facts.identity.recreated = true;
      const replacement = identify(work);
      const events = parseEvents(read(join(work, 'cgroup.events')));
      Object.assign(facts.identity, { replacement, events, replacementEmpty: events?.populated === 0 });
    });
  },
  async migration(ctx, facts) {
    const target = await start(ctx, 'target');
    const run = await start(ctx, 'scope', { migration: true });
    const { ControlGroup } = await readProperties(ctx.dir, 'init.scope', facts, ['ControlGroup']);
    if (!ControlGroup?.endsWith('/init.scope')) throw new Error('Cannot locate the user manager cgroup');
    const manager = cgroupPath(ControlGroup);
    const managerPids = members(manager);
    if (!managerPids.some((pid) => optional(() => read(`/proc/${pid}/comm`))?.trim() === 'systemd' &&
        group(pid) === ControlGroup)) throw new Error('No user manager process verified in init.scope');
    const targets = {
      control: { path: run.ready.control, group: run.ready.controlGroup },
      secondScope: { path: target.ready.scope, group: target.ready.scopeGroup },
      manager: { path: manager, group: ControlGroup },
    };
    for (const item of Object.values(targets)) item.identity = identify(item.path);
    facts.targets = { targets, managerPids };
    publish(run.dir, 'migration-targets', { targets, workGroup: run.ready.workGroup });
    facts.attempts = {};
    for (const name of MIGRATIONS) facts.attempts[name] = await waitRecord(run.dir, `migration-${name}`);
  },
  async 'manager-absent'(ctx, facts) {
    const unit = `${ctx.prefix}${ctx.next()}.scope`;
    const startedAt = nowNs();
    const run = startFixture({ role: 'worker', dir: ctx.dir, unit, runtime: 6 }, { bus: false });
    const result = await run.done;
    facts.refused = { variablesRemoved: true, started: record(ctx.dir, 'worker-start') !== null, code: result.code,
      elapsedMs: elapsed(startedAt), limitMs: 4_000, stderr: result.stderr.slice(0, 300), signal: result.signal,
      error: result.error, launch: launchIdentity(run) };
  },
  async nested(ctx, facts) {
    const dir = join(ctx.dir, 'inner');
    mkdirSync(dir, { mode: 0o700 });
    const inner = { role: 'worker', dir, unit: `${ctx.prefix}${ctx.next()}.scope`, runtime: 18 };
    let ready;
    try {
      const outer = await start(ctx, 'outer', { nested: inner });
      const launch = await waitRecord(outer.dir, 'nested-launch');
      ready = await waitRecord(dir, 'ready');
      facts.placement = { from: launch.from, outerControl: outer.ready.controlGroup, outerScope: outer.ready.scopeGroup,
        outerUnit: outer.config.unit, innerUnit: inner.unit, innerScope: ready.scopeGroup, innerControl: ready.controlGroup,
        actual: group(ready.workerPid), insideOuter: ready.scopeGroup.startsWith(`${outer.ready.scopeGroup}/`) };
    } finally {
      publish(dir, 'stop', { atNs: nowNs() });
      if (ready) await until(() => live(ready.worker) === false, Boolean, 1_500, 'nested worker exit');
    }
  },
  async load(ctx, facts) {
    const rounds = facts.rounds = { scoped: [], plain: [] };
    const clock = facts.clock = await getClockTicks(ctx.dir);
    const hz = Number(clock.stdout.trim());
    if (clock.code !== 0 || !Number.isSafeInteger(hz) || hz <= 0) throw new Error('Cannot read Linux clock tick frequency');
    for (const [kind, rows] of Object.entries(rounds)) {
      for (let i = 0; i < 10; i++) rows.push(await loadRound(ctx, kind, i, hz));
    }
    facts.distributions = Object.fromEntries(Object.entries(rounds).map(([kind, rows]) => [kind,
      Object.fromEntries(['wallMs', 'childCpuMs', 'peakRssKiB', 'cgroupPeakBytes', 'processStarts']
        .map((key) => [key, distribution(rows.map((row) => row[key]))]))]));
  },
};

async function loadRound(ctx, kind, index, hz) {
  const plain = kind === 'plain';
  const before = proc(process.pid);
  const started = nowNs();
  const run = await start(ctx, `${kind}-${index + 1}`, { payload: { role: 'load' } }, { plain });
  const entry = await waitRecord(run.dir, 'entry-granted');
  const closed = await waitRecord(run.dir, 'closed-granted');
  const payload = await waitRecord(run.dir, 'payload-end');
  const groupPeak = plain ? null : optional(() => read(join(run.ready.scope, 'memory.peak')).trim());
  const scopedEmpty = plain || await withWork(run, (work) => {
    const sample = work.sample();
    return sameIdentity(sample.identity, run.ready.workIdentity) === true && sample.events?.populated === 0;
  });
  await stop(run);
  const wallMs = elapsed(started);
  const after = proc(process.pid);
  const worker = record(run.dir, 'worker-end');
  const launcher = plain ? null : launchIdentity(run);
  const pids = [run.result.pid, launcher?.pid, run.ready.worker.pid, closed.pid];
  const childCpuTicks = after.childUserTicks + after.childSystemTicks - before.childUserTicks - before.childSystemTicks;
  return { complete: run.result.code === 0 && closed.code === 0 && scopedEmpty && entry.self.pid === closed.pid &&
      !!worker && (plain || !!launcher) && read(join(run.dir, 'load.log')) === 'qualification\n',
    wallMs, childCpuTicks, childCpuMs: childCpuTicks * 1_000 / hz,
    peakRssKiB: worker ? Math.max(worker.peakRssKiB, payload.peakRssKiB) : null,
    cgroupPeakBytes: /^\d+$/.test(groupPeak) ? Number(groupPeak) : null, pids,
    processStarts: new Set(pids.filter(Boolean)).size,
    beforeCpu: before, afterCpu: after, worker, payload };
}

export async function collectCase(name, ctx, facts) {
  ctx.fixtures = [];
  try {
    await cases[name](ctx, facts);
  } catch (error) {
    facts.error = { code: error.code ?? null, message: error.message };
  } finally {
    const cleanup = await Promise.allSettled(ctx.fixtures.map(stop));
    facts.fixtures = ctx.fixtures.map((run, i) => ({ config: run.config, ready: run.ready, result: run.result,
      cleanupError: cleanup[i].status === 'rejected' ? cleanup[i].reason.message : null }));
  }
}
