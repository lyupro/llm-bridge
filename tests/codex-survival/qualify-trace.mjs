/** OW-098 D57: Qualify job trace and pipe evidence before a paid trial. */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { removeTempTree } from '../temp-tree.mjs';
import { launchOwnedJob, launchProcessObserver } from './owned-job.mjs';
import { processStatus, verdict } from './qualify-ownership.mjs';
import { createQualificationRoot } from './qualification-root.mjs';
import { writeShim } from './trace-fixture.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const FIXTURE = fileURLToPath(new URL('./trace-fixture.mjs', import.meta.url));
const CASES = { chain: 8, 'worker-death': 8, 'pipe-holder': 5, 'pipe-free': 5, 'inspection-harmless': 5 };
const LIMIT_MS = 60_000;
const LIMIT_STARTS = 40;
const DRAIN_MS = 500;
const isChain = (name) => name === 'chain' || name === 'worker-death';
export const millis = (time) => Number(BigInt(time) / 10_000n - 11_644_473_600_000n);
export const childEnded = (child) => child.exitCode !== null || child.signalCode !== null || child.pid === undefined;

function read(dir, name, json = true) {
  try {
    const data = readFileSync(join(dir, name), 'utf8');
    return json ? JSON.parse(data) : data;
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

function counter(dir) {
  const contents = read(dir, 'leaf.log', false);
  if (contents === null) return 0;
  const lines = contents.split('\n').slice(0, -1);
  return lines.every((line, i) => line === String(i + 1)) ? lines.length : null;
}

export async function poll(until, test) {
  do {
    const value = await test();
    if (value) return value;
    await sleep(Math.min(25, Math.max(0, until - Date.now())));
  } while (Date.now() < until);
  return null;
}

async function requireEvidence(until, message, test) {
  const value = await poll(until, test);
  if (value === null) throw new Error(message);
  return value;
}

export function traceLinks(trace, links) {
  if (!trace?.complete || !links.length || links.some((link) => !link?.pid || !link.executable)) return null;
  return trace.entries.length === links.length && links.every(({ pid, parent, executable, created }) => {
    const fact = trace.entries.find((entry) => entry.pid === pid);
    return fact && fact.parentPid === parent && (!created || fact.created === created) &&
      win32.basename(fact.image).toLowerCase() === win32.basename(executable).toLowerCase();
  });
}

export function pipeMembership(snapshot, identity, test = () => true) {
  if (!snapshot?.stable || !identity || snapshot.unknown.includes(identity.pid) ||
      !snapshot.members.some((member) => member.pid === identity.pid && member.created === identity.created)) return null;
  return snapshot.groups.some((group) => group.some((holder) => holder.pid === identity.pid && test(holder, group)));
}

export function drainAfterExit(ends, leaf, workerPid) {
  if (ends?.length !== 2 || !ends.every(Boolean) || leaf?.status !== 'exited') return null;
  const exit = millis(leaf.exited);
  return ends.every(({ pid, at }) => pid === workerPid && at >= exit - 32 && at <= exit + DRAIN_MS);
}

export function caseVerdict(checks, cleanup) {
  return verdict([...checks, cleanup, checks.length ? true : null]);
}

function inspectRow(run, label, value) {
  run.row.observations.push({ at: Date.now(), sample: label, value });
  return value;
}

function check(run, label, value) {
  run.row.checks.push({ label, value });
}

function member(trace, pid) {
  return trace.entries.find((entry) => entry.pid === pid && entry.created);
}

async function takeTrace(run, label) {
  const trace = inspectRow(run, label, await run.owner.trace());
  if (trace.totalProcesses !== null) run.row.memberStarts = Math.max(run.row.memberStarts, trace.totalProcesses);
  for (const fact of trace.entries) if (fact.created) run.identities.set(fact.pid, fact);
  return trace;
}

async function observe(run, facts) {
  const samples = [];
  for (let i = 0; i < facts.length; i += 32) {
    samples.push(...await run.observer.observe(facts.slice(i, i + 32).map((fact) => fact.pid)));
  }
  return facts.map((fact, i) => ({ ...samples[i], observedStatus: processStatus(fact, samples[i]) }));
}

function signal(run, name) {
  writeFileSync(join(run.dir, name), '', 'utf8');
  return inspectRow(run, name, Date.now());
}

async function chainCase(run, cutoff, workerLink) {
  const witnesses = await requireEvidence(cutoff, 'Missing chain launch or exit witnesses', () => {
    const cmd = read(run.dir, 'cmd.launch.json');
    const shim = read(run.dir, 'shim.entered.json');
    const leaf = read(run.dir, 'leaf.launch.json');
    const entered = read(run.dir, 'leaf.entered.json');
    const short = read(run.dir, 'short.launch.json');
    const shortExit = read(run.dir, 'short.exit.json');
    return cmd && shim && leaf && entered && short && shortExit && counter(run.dir) > 0 &&
      { cmd, shim, leaf, entered, short, shortExit };
  });
  inspectRow(run, 'fixture ancestry and short exit', witnesses);
  const { cmd, shim, leaf, entered, short, shortExit } = witnesses;
  const links = [workerLink, cmd, { ...shim, executable: process.execPath }, leaf, short];
  const ready = await takeTrace(run, 'chain ready');
  // Windows can add a console host for any console program of the chain.
  const consolePath = join(process.env.SystemRoot, 'System32', 'conhost.exe');
  const hosts = ready.entries.filter((entry) => links.some(({ pid }) => pid === entry.parentPid) &&
    entry.image?.toLowerCase() === consolePath.toLowerCase());
  if (hosts.length) {
    const independent = inspectRow(run, 'independent console host identity', await observe(run, hosts));
    check(run, 'OS console hosts independently observed with same creation identity',
      hosts.every((host, i) => independent[i].created === host.created && independent[i].observedStatus === 'alive'));
    links.push(...hosts.map((host) => ({ ...host, parent: host.parentPid, executable: consolePath })));
  }
  check(run, 'complete trace agrees with independent ancestry and images', traceLinks(ready, links));
  check(run, 'launch and entry witnesses agree', shim.parent === cmd.pid && leaf.parent === shim.pid &&
    entered.pid === leaf.pid && entered.parent === shim.pid && short.parent === shim.pid &&
    shortExit.pid === shim.pid && shortExit.child === short.pid && shortExit.code === 23);
  const shortFact = member(ready, short.pid);
  check(run, 'short process has a kernel exit time and its independently observed code', ready.complete
    ? shortFact?.status === 'exited' && shortFact.exitCode === shortExit.code &&
      millis(shortFact.exited) >= short.requestedAt - 32 && millis(shortFact.exited) <= shortExit.at + 32
    : null);
  if (shortFact?.exited) run.row.shortLifetimeMs = millis(shortFact.exited) - millis(shortFact.created);

  if (run.row.name === 'worker-death') {
    const live = links.slice(0, 4).map(({ pid }) => member(ready, pid)).filter(Boolean);
    const independent = inspectRow(run, 'independent pre-kill liveness', await observe(run, live));
    check(run, 'workers and descendants alive at trigger', live.length === 4 && ready.complete
      ? independent.every((fact) => fact.observedStatus === 'alive') : null);
    const trigger = inspectRow(run, 'worker-only kill requested', Date.now());
    await run.owner.killWorker();
    await sleep(250);
    const after = await takeTrace(run, 'worker-death cutoff before job close');
    const worker = member(after, workerLink.pid);
    const independentAfter = inspectRow(run, 'independent cutoff identities',
      await observe(run, [workerLink, ...after.entries.filter((entry) => entry.created && entry.pid !== workerLink.pid)]));
    check(run, 'worker alone targeted and its termination timed', after.complete
      ? worker?.status === 'exited' && worker.exitCode === 1 && millis(worker.exited) >= trigger - 32 &&
        independentAfter[0].observedStatus === 'gone' : null);
    check(run, 'complete lifetime accounting at cutoff', traceLinks(after, links));
    run.row.descendantsAtCutoff = Object.fromEntries(Object.entries({ cmd, shim, leaf, short, consoleHost: hosts[0] })
      .filter(([, link]) => link)
      .map(([role, link]) => [role, member(after, link.pid) ?? null]));
    return;
  }

  signal(run, 'release');
  const known = links.map(({ pid }) => member(ready, pid)).filter(Boolean);
  if (known.length === links.length) {
    await poll(cutoff, async () => (await observe(run, known)).every((fact) => fact.observedStatus === 'gone'));
  }
  const end = await takeTrace(run, 'natural chain exit');
  check(run, 'ancestry retained through natural exit', traceLinks(end, links));
  check(run, 'kernel exit times and codes for all links', end.complete
    ? links.every(({ pid }) => {
      const fact = member(end, pid);
      return fact?.status === 'exited' && millis(fact.exited) >= millis(fact.created) - 32 &&
        fact.exitCode === (pid === short.pid ? 23 : 0);
    }) : null);
}

const endsAt = (run) => ['stdout', 'stderr'].map((name) => read(run.dir, `${name}.end.json`));

async function pipeCase(run, cutoff, workerLink) {
  const witnesses = await requireEvidence(cutoff, 'Missing wrapper and writing leaf witnesses', () => {
    const leaf = read(run.dir, 'leaf.launch.json');
    const entered = read(run.dir, 'leaf.entered.json');
    const wrapper = read(run.dir, 'wrapper.launch.json');
    const wrapperEntered = read(run.dir, 'wrapper.entered.json');
    const writes = counter(run.dir);
    return leaf && entered && wrapper && wrapperEntered && writes > 0 && { leaf, entered, wrapper, wrapperEntered, writes };
  });
  const free = run.row.name === 'pipe-free';
  const { leaf, entered, wrapper, wrapperEntered, writes } = inspectRow(run, 'fixture pipe readiness', witnesses);
  check(run, 'pipe fixture ancestry independently witnessed', wrapper.parent === workerLink.pid &&
    wrapperEntered.pid === wrapper.pid && wrapperEntered.parent === workerLink.pid && entered.pid === leaf.pid &&
    entered.parent === leaf.parent && leaf.parent === (free ? workerLink.pid : wrapper.pid));
  const ready = await takeTrace(run, 'pipe fixture alive');
  check(run, 'complete trace of pipe fixture', traceLinks(ready, [workerLink, wrapper, leaf]));
  const leafIdentity = member(ready, leaf.pid);
  const wrapperIdentity = member(ready, wrapper.pid);
  const first = inspectRow(run, 'pipe inspection before wrapper exit', await run.owner.pipes());
  if (run.row.name === 'inspection-harmless') {
    const armed = inspectRow(run, 'wrapper stdin read armed', read(run.dir, 'stdin.armed.json'));
    check(run, 'inspection includes wrapper waiting on stdin', armed ? armed.pid === wrapper.pid : null);
  }
  if (!free) {
    const parentInspected = pipeMembership(first, wrapperIdentity);
    check(run, 'same pipe object shared as wrapper stdout and leaf nonstandard fd', parentInspected === null
      ? null : pipeMembership(first, leafIdentity, (holder, group) => !holder.stdout && !holder.stderr &&
        group.some((peer) => peer.pid === wrapper.pid && peer.stdout)));
    check(run, 'same stderr object held by both processes', parentInspected === null
      ? null : pipeMembership(first, leafIdentity, (holder, group) => holder.stderr &&
        group.some((peer) => peer.pid === wrapper.pid && peer.stderr)));
  }
  signal(run, 'exit-wrapper');
  const wrapperExit = await requireEvidence(cutoff, 'Missing wrapper exit witness', () => read(run.dir, 'wrapper.exit.json'));
  inspectRow(run, 'worker observed wrapper exit', wrapperExit);
  check(run, 'wrapper exited normally', wrapperExit.pid === workerLink.pid && wrapperExit.child === wrapper.pid &&
    wrapperExit.code === 0);
  if (free) await poll(cutoff, () => endsAt(run).every(Boolean));
  const second = inspectRow(run, 'pipe inspection after wrapper exit', await run.owner.pipes());
  const status = pipeMembership(second, leafIdentity);
  check(run, free ? 'leaf proved pipe-free' : 'leaf still holds inherited stderr', free
    ? status === null ? null : !status
    : pipeMembership(second, leafIdentity, (holder) => holder.stderr));
  if (!free) {
    check(run, 'leaf still holds nonstandard output after wrapper exit',
      pipeMembership(second, leafIdentity, (holder) => !holder.stdout && !holder.stderr));
  } else {
    const baseline = pipeMembership(first, leafIdentity);
    check(run, 'leaf held no pipe at readiness', baseline === null ? null : !baseline);
  }
  const ends = inspectRow(run, 'worker stream ends with leaf active', endsAt(run));
  const before = counter(run.dir);
  const later = await poll(Math.min(cutoff, Date.now() + 500), () => counter(run.dir) > before && counter(run.dir));
  const independentlyAlive = leafIdentity ? (await observe(run, [leafIdentity]))[0] : null;
  inspectRow(run, 'file growth and identity after sampling', { before, later, independentlyAlive });
  check(run, 'same leaf still wrote after wrapper exit', later !== null && before >= writes && independentlyAlive
    ? independentlyAlive.observedStatus === 'alive' : null);
  check(run, free ? 'both pipes closed before subsequent writes' : 'neither pipe closed while leaf wrote', free
    ? ends.every((end) => end?.pid === workerLink.pid)
    : endsAt(run).every((end) => end === null));
  signal(run, 'release');
  if (!free) {
    const drained = await poll(cutoff, () => {
      const samples = endsAt(run);
      return samples.every(Boolean) && samples;
    });
    const after = await takeTrace(run, 'after leaf release');
    const leafEnd = member(after, leaf.pid);
    inspectRow(run, 'stream ends after last holder released', drained);
    const lag = after.complete ? drainAfterExit(drained, leafEnd, workerLink.pid) : null;
    check(run, 'stream ends follow the natural last-holder exit within the drain window',
      lag === null && after.complete && leafEnd?.status === 'exited' && Date.now() > millis(leafEnd.exited) + DRAIN_MS
        ? false : lag);
    check(run, 'last holder exited normally', after.complete && leafEnd?.status === 'exited' ? leafEnd.exitCode === 0 : null);
  }
}

async function cleanup(run, workerRequested) {
  if (!run.owner) { await removeTempTree(run.dir); return true; }
  const { child } = run.owner;
  let listed = !workerRequested;
  let closed = false;
  try {
    if (workerRequested) {
      for (const fact of await run.owner.list()) run.identities.set(fact.pid, fact);
      listed = true;
    }
    await run.owner.close();
    closed = true;
  } catch (error) {
    inspectRow(run, 'cleanup transport', error.message);
    if (!childEnded(child)) child.kill('SIGKILL');
  }
  const until = Math.min(run.deadline - 500, Date.now() + 1_500);
  const helperEnded = await poll(until, () => childEnded(child));
  const survivors = () => observe(run, [...run.identities.values()]);
  const gone = await poll(until, async () => (await survivors()).every((fact) => fact.observedStatus === 'gone'));
  inspectRow(run, 'independent cleanup', { listed, closed, helperEnded, facts: await survivors() });
  if (!listed || !helperEnded || !gone) return null;
  await removeTempTree(run.dir);
  run.row.removed = true;
  return !workerRequested || closed;
}

async function trial(makeTree, row, observer, deadline) {
  const dir = makeTree(`${row.name}-`);
  const run = { dir, row, observer, deadline, identities: new Map() };
  row.directory = dir;
  const expiry = Math.min(deadline - 2_500, Date.now() + 10_000);
  let workerRequested = false;
  try {
    const shim = isChain(row.name) ? writeShim(dir) : '-';
    run.owner = launchOwnedJob({ cwd: dir, deadline: expiry, timeoutMs: 4_000 });
    row.helperStarts = Number(Boolean(run.owner.child.pid));
    const helper = await run.owner.ready;
    row.helperStarts += helper.compilerStarts;
    workerRequested = true;
    const worker = await run.owner.start(process.execPath, [FIXTURE, dir, String(expiry), row.name, 'worker', shim], dir);
    const link = { ...worker, parent: helper.process.pid, executable: process.execPath };
    run.identities.set(worker.pid, worker);
    row.memberStarts = 1;
    await run.owner.resume();
    const cutoff = Math.min(expiry - 2_000, Date.now() + 4_500);
    if (isChain(row.name)) await chainCase(run, cutoff, link);
    else await pipeCase(run, cutoff, link);
  } catch (error) {
    inspectRow(run, 'case error', error.message);
    check(run, 'required evidence obtained', null);
  } finally {
    try { row.cleanup = await cleanup(run, workerRequested); }
    catch (error) { inspectRow(run, 'cleanup error', error.message); }
    row.verdict = caseVerdict(row.checks.map(({ value }) => value), row.cleanup);
  }
}

async function main() {
  console.log('This qualification starts no Codex and spends no quota.');
  const startedAt = Date.now();
  const deadline = startedAt + LIMIT_MS - 1_000;
  const { root, makeTree } = createQualificationRoot('d57-trace-');
  const record = {
    startedAt, limits: { milliseconds: LIMIT_MS, starts: LIMIT_STARTS },
    plannedMaximumStarts: 3 + Object.values(CASES).reduce((sum, count) => sum + count, 0),
    observerStarts: 0,
    cases: Object.entries(CASES).map(([name, maximumStarts]) => ({
      name, maximumStarts, helperStarts: 0, memberStarts: 0, cleanup: null, verdict: 'unknown', observations: [], checks: [],
    })),
  };
  const publish = () => {
    record.finishedAt = Date.now();
    record.confirmedStarts = 1 + record.observerStarts +
      record.cases.reduce((count, row) => count + row.helperStarts + row.memberStarts, 0);
    const path = join(root, 'qualification.json');
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    console.log(path);
  };
  const watchdog = setTimeout(() => {
    record.error = 'Whole-program deadline expired';
    publish();
    process.exit(1); // Closing the owner's command pipe also closes its job.
  }, Math.max(0, startedAt + LIMIT_MS - Date.now()));
  let observer;
  try {
    if (record.plannedMaximumStarts > LIMIT_STARTS) throw new Error('Insufficient start budget');
    if (process.env.NODE_TEST_CONTEXT || process.env.LLM_BRIDGE_TEST_TMP) throw new Error('Qualification must run outside npm test');
    observer = launchProcessObserver({ deadline, cwd: root, timeoutMs: 4_000 });
    record.observerStarts = Number(Boolean(observer.child.pid));
    record.observerStarts += (await observer.ready).compilerStarts;
    for (const row of record.cases) {
      if (Date.now() + 10_000 > deadline) throw new Error('Insufficient time to start another trial');
      await trial(makeTree, row, observer, deadline);
      if (row.cleanup === null) throw new Error(`Cleanup could not be verified for ${row.name}`);
    }
  } catch (error) {
    record.error = error.message;
  } finally {
    if (observer) {
      try { await observer.close(); }
      catch { if (!childEnded(observer.child)) observer.child.kill('SIGKILL'); }
      if (!await poll(Math.min(deadline, Date.now() + 500), () => childEnded(observer.child))) {
        observer.child.kill('SIGKILL');
        record.error ??= 'Sampler shutdown could not be confirmed';
      }
    }
    clearTimeout(watchdog);
    publish();
  }
  if (record.error || record.cases.some((row) => row.verdict !== 'pass')) process.exitCode = 1;
}

if (resolve(process.argv[1] ?? '') === SCRIPT) await main();
