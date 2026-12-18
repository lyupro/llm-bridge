/** OW-098 D57: Measure one worker-only death, then verify bounded cleanup. */
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { removeTempTree } from '../temp-tree.mjs';
import { FAKE_PROCESS_FILE } from './fake-codex.mjs';
import { launchOwnedJob, launchProcessObserver } from './owned-job.mjs';
import { acquireTrialLock, makeTrialTrees, paidCodex, paidFixtureParent, parseTrialArgs, prepareOrder, trialRoot, trialProfile }
  from './survival-launch.mjs';
import { childEnded, millis, poll } from './qualify-trace.mjs';
import { processStatus } from './qualify-ownership.mjs';
import { CLOCK_MARGIN_MS, codexIdentity, identityMatches, parseWrites, pipeHolders, sameProcess, survivalVerdict, writerMembership }
  from './survival-verdict.mjs';
import { RETURN_FILE } from './survival-worker.mjs';
import { MAX_WRITER_MS, writerPaths } from './survival-writer.mjs';

const WORKER = fileURLToPath(new URL('./survival-worker.mjs', import.meta.url));
const LIMIT_MS = 120_000;
// Real Codex adds its own sandbox helpers and shells. Stopping a paid trial over a few of them wastes its quota.
const LIMIT_STARTS = 48;
const CLEANUP_RESERVE_MS = 15_000;
// Long enough to see whether Codex notices the closed pipes, not only whether the tool outlives the worker.
const OBSERVE_MS = 15_000;
const QUIET_MS = 750;
const MAX_FILE_BYTES = 64 * 1024;
const clockOffset = () => Date.now() - performance.now();

function read(path, json = true) {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return null;
    const text = readFileSync(path, 'utf8');
    return json ? JSON.parse(text) : text;
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

function treeSnapshot(root) {
  const rows = [];
  function walk(dir, prefix, depth) {
    for (const name of readdirSync(dir).sort()) {
      if (rows.length === 64) return false;
      const path = join(dir, name);
      let stat;
      try { stat = lstatSync(path); }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
      const relative = prefix + name;
      rows.push({ path: relative, bytes: stat.size, modifiedAt: stat.mtimeMs });
      if (stat.isDirectory() && (depth === 4 || !walk(path, `${relative}/`, depth + 1))) return false;
    }
    return true;
  }
  return { complete: walk(root, '', 0), entries: rows };
}

function writerSample(run) {
  const { identity: idPath, log } = writerPaths(run.order.repo, run.order.marker);
  const fact = read(idPath);
  const attributed = fact?.marker === run.order.marker && fact.expiry === run.order.expiry &&
    Number.isInteger(fact.pid) && fact.pid > 0 && fact.pid <= 0x7fff_ffff &&
    Number.isSafeInteger(fact.startedAt) && fact.startedAt >= run.resumeAt - CLOCK_MARGIN_MS &&
    Number.isSafeInteger(fact.processStartedAt) && fact.processStartedAt <= fact.startedAt &&
    fact.startedAt < fact.expiry && fact.expiry - fact.startedAt <= MAX_WRITER_MS;
  if (attributed) {
    run.writer ??= fact;
    run.record.writer = run.writer;
  }
  const raw = read(log, false);
  const matches = attributed && ['pid', 'startedAt', 'processStartedAt'].every((key) => fact[key] === run.writer[key]);
  const writes = matches ? parseWrites(raw, run.writer) : null;
  return { at: Date.now(), writes, raw, present: fact !== null || raw !== null };
}

function snapshot(run, label) {
  const { at, writes, raw } = writerSample(run);
  if (Math.abs(clockOffset() - run.clockOffset) > CLOCK_MARGIN_MS) run.record.clock.stable = false;
  run.record.tree.push({ label, at, writeCount: writes?.length ?? null, lastWrite: writes?.at(-1) ?? null,
    writerBytes: raw === null ? null : Buffer.byteLength(raw), ...treeSnapshot(run.order.repo) });
  return writes;
}

async function observe(run, pids) {
  const unique = [...new Set(pids)];
  const result = [];
  for (let i = 0; i < unique.length; i += 32) {
    result.push(...await run.observer.observe(unique.slice(i, i + 32)));
  }
  return result;
}

async function trace(run, name) {
  const value = await run.owner.trace();
  run.record.traces[name] = value;
  for (const fact of value.entries) if (fact.created) run.identities.set(`${fact.pid}:${fact.created}`, fact);
  if (value.totalProcesses !== null) run.record.starts.members = Math.max(run.record.starts.members, value.totalProcesses);
  return value;
}

function starts(record) {
  return 1 + record.starts.helpers + record.starts.compilers + record.starts.members +
    Number(record.writerInJob === false);
}

function enforceBudget(run, trace) {
  // Reserve one start for a sandbox service launching the prepared writer outside the job.
  const outsideAllowance = Number(run.record.writerInJob === 'unknown');
  if (trace.totalProcesses === null || starts(run.record) + outsideAllowance >= LIMIT_STARTS) {
    throw new Error('Trial start accounting is unavailable or has reached the stop limit');
  }
}

async function classifyWriter(run, sample) {
  if (!run.writer) return;
  const [outside] = await observe(run, [run.writer.pid]);
  run.record.writerObservation = outside;
  if (identityMatches(run.writer, outside)) run.writerRef ??= outside;
  run.writerRef ??= sample.entries.find((fact) => identityMatches(run.writer, fact));
  const membership = writerMembership(run.writer, sample, outside);
  if (membership !== 'unknown') run.record.writerInJob = membership;
}

const entryFor = (trace, identity) => trace?.entries.find((fact) => sameProcess(fact, identity));

async function readiness(run, readyUntil) {
  let nextTraceAt = 0;
  return poll(readyUntil, async () => {
    if (Date.now() >= readyUntil) return null;
    if (Date.now() < nextTraceAt) return null;
    nextTraceAt = Date.now() + 250;
    const sample = await trace(run, 'candidate');
    enforceBudget(run, sample);
    if ((writerSample(run).writes?.length ?? 0) < 3) return null;
    await classifyWriter(run, sample);
    const codex = codexIdentity({
      trace: sample, worker: run.worker, mode: run.record.mode, node: process.execPath,
      native: read(join(run.order.evidence, FAKE_PROCESS_FILE)), shim: run.record.executables.command.path,
    });
    if (!codex || entryFor(sample, run.worker)?.status !== 'alive' || codex.native.status !== 'alive') return null;
    const [independent] = await observe(run, [codex.native.pid]);
    if (processStatus(codex.native, independent) !== 'alive') return null;
    const writes = snapshot(run, 'readiness');
    if (!writes || writes.length < 3) return null;
    run.record.pipes.before = await run.owner.pipes();
    const immediatelyBefore = await trace(run, 'beforeKill');
    enforceBudget(run, immediatelyBefore);
    if (entryFor(immediatelyBefore, codex.native)?.status !== 'alive' ||
        entryFor(immediatelyBefore, run.worker)?.status !== 'alive' || Date.now() >= readyUntil) return null;
    return { at: Date.now(), writeCount: writes.length, codex, independent };
  });
}

async function measure(run, codex, settings) {
  const { record, dirs, deadline } = run;
  const options = { cwd: dirs.evidence, deadline: deadline - 3_000 };
  run.owner = launchOwnedJob({ ...options, preserveTemp: record.mode === 'paid' });
  record.starts.helpers += Number(Boolean(run.owner.child.pid));
  run.observer = launchProcessObserver(options);
  record.starts.helpers += Number(Boolean(run.observer.child.pid));
  const helpers = await Promise.allSettled([run.owner.ready, run.observer.ready]);
  record.helpers = helpers.filter(({ status }) => status === 'fulfilled').map(({ value }) => value);
  record.starts.compilers = record.helpers.reduce((total, { compilerStarts }) => total + compilerStarts, 0);
  for (const helper of helpers) if (helper.status === 'rejected') throw helper.reason;

  run.order = prepareOrder(record.mode, dirs, codex, settings, deadline);
  record.expiry = run.order.expiry;
  record.executables.codex = { path: run.order.codex.executable, version: run.order.codex.versionLine };
  snapshot(run, 'initial');
  run.workerRequested = true;
  run.worker = await run.owner.start(process.execPath, [WORKER, dirs.evidence], dirs.repo);
  run.identities.set(`${run.worker.pid}:${run.worker.created}`, run.worker);
  record.starts.members = 1;
  run.resumeAt = Date.now();
  await run.owner.resume();

  const readyUntil = Math.min(run.order.expiry - OBSERVE_MS - 4_000, deadline - CLEANUP_RESERVE_MS - OBSERVE_MS - 4_000);
  record.ready = await readiness(run, readyUntil);
  if (!record.ready) throw new Error('Readiness was not proved before the trigger cutoff');
  record.killRequestedAt = Date.now();
  await run.owner.killWorker();
  record.killAcknowledgedAt = Date.now();
  const observationEnd = record.killAcknowledgedAt + OBSERVE_MS;
  record.observationEnd = observationEnd;
  const immediate = await trace(run, 'immediate');
  record.pipes.immediate = await run.owner.pipes();
  run.writes = snapshot(run, 'immediate');
  enforceBudget(run, immediate);
  if (entryFor(immediate, run.worker)?.status !== 'exited') {
    const exited = await poll(Math.min(observationEnd, Date.now() + 500), async () => {
      const sample = await trace(run, 'confirmedExit');
      enforceBudget(run, sample);
      return entryFor(sample, run.worker)?.status === 'exited';
    });
    if (exited) record.pipes.confirmedExit = await run.owner.pipes();
  }
  record.independentAfterKillAt = Date.now();
  record.independentAfterKill = await observe(run, [run.worker.pid, record.ready.codex.native.pid]);
  record.independentAfterKillThrough = Date.now();
  for (let next = record.killAcknowledgedAt + 500; next < observationEnd && Date.now() < observationEnd; next += 500) {
    await sleep(Math.max(0, next - Date.now()));
    const window = await trace(run, `window-${next - record.killAcknowledgedAt}`);
    run.writes = snapshot(run, 'window') ?? run.writes;
    enforceBudget(run, window);
  }
  await sleep(Math.max(0, observationEnd - Date.now()));
  const cutoff = await trace(run, 'cutoff');
  run.writes = snapshot(run, 'cutoff') ?? run.writes;
  record.pipes.cutoff = await run.owner.pipes();
  enforceBudget(run, cutoff);
}

function decide(run) {
  const { record } = run;
  const samples = Object.entries(record.traces).filter(([name]) =>
    ['immediate', 'confirmedExit', 'cutoff'].includes(name) || name.startsWith('window-')).map(([, sample]) => sample);
  const trace = samples.at(-1);
  const worker = samples.map((sample) => entryFor(sample, run.worker)).find((fact) => fact?.status === 'exited');
  const confirmedExit = worker?.status === 'exited' && worker.exitCode === 1 &&
    millis(worker.exited) >= record.killRequestedAt - CLOCK_MARGIN_MS &&
    millis(worker.exited) <= record.observationEnd ? worker : null;
  const observedExit = processStatus(run.worker, record.independentAfterKill?.[0]) === 'gone' ? {
    pid: run.worker.pid, killRequestedAt: record.killRequestedAt, observedGoneBy: record.independentAfterKillThrough,
  } : null;
  const codex = record.ready?.codex.native;
  const codexObservedAlive = confirmedExit && (samples.some((sample) =>
    BigInt(sample.sampledFrom) >= BigInt(confirmedExit.exited) && entryFor(sample, codex)?.status === 'alive') ||
    (record.independentAfterKillAt > millis(confirmedExit.exited) + CLOCK_MARGIN_MS &&
      processStatus(codex, record.independentAfterKill?.[1]) === 'alive'));
  // The independent observer queries the worker first, then the pinned Codex identity.
  const independentlySurvived = observedExit && processStatus(codex, record.independentAfterKill?.[1]) === 'alive';
  record.clock.stable &&= Math.abs(clockOffset() - run.clockOffset) <= CLOCK_MARGIN_MS;
  record.pipes.holders = Object.fromEntries(['immediate', 'confirmedExit', 'cutoff'].filter((key) => record.pipes[key]).map((key) =>
    [key, pipeHolders(record.pipes.before, record.pipes[key], record.ready?.codex.wrapper)]));
  record.verdict = survivalVerdict({
    ready: record.ready, workerExit: confirmedExit ?? observedExit, codexObservedAlive: codexObservedAlive || independentlySurvived,
    trace, writes: run.writes,
    last: run.writes?.at(-1), writerInJob: record.writerInJob, expiry: record.expiry,
    observationEnd: record.observationEnd, clocksStable: record.clock.stable, afterPipes: record.pipes.cutoff,
    writerAtCutoff: trace?.entries.find((fact) => identityMatches(run.writer, fact)),
  });
}

async function stopHelper(run, helper, role, cleanup) {
  if (!helper) return;
  cleanup[`${role}CloseRequestedAt`] = Date.now();
  try { await helper.close(); cleanup[`${role}Closed`] = true; cleanup[`${role}ClosedAt`] = Date.now(); }
  catch { if (!childEnded(helper.child)) helper.child.kill(); }
  cleanup[`${role}Exited`] = Boolean(await poll(Math.min(run.deadline - 1_000, Date.now() + 1_500),
    () => childEnded(helper.child)));
  if (!cleanup[`${role}Exited`] && !childEnded(helper.child)) helper.child.kill();
}

async function verifyQuietWriter(run, cleanup) {
  if (!run.resumeAt) return;
  const requireExpiry = run.record.writerInJob !== true || !cleanup.ownerClosed;
  if (requireExpiry) {
    cleanup.waitedForWriterExpiry = true;
    await sleep(Math.max(0, run.order.expiry + CLOCK_MARGIN_MS - Date.now()));
  }
  const first = writerSample(run);
  await sleep(QUIET_MS);
  const last = writerSample(run);
  cleanup.writerStoppedGrowing = first.raw === last.raw &&
    (last.writes !== null || (!first.present && !last.present));
  if (run.writer) {
    const [fact] = await observe(run, [run.writer.pid]);
    const pinned = run.writerRef;
    cleanup.writerProcess = fact;
    cleanup.writerExitVerified = identityMatches(run.writer, pinned) && processStatus(pinned, fact) === 'gone';
  }
  snapshot(run, 'cleanup');
}

async function cleanup(run) {
  const { record } = run;
  const status = record.cleanup;
  try {
    if (run.worker && Date.now() < run.deadline - 8_000) {
      const last = await trace(run, 'beforeClose');
      await classifyWriter(run, last);
    }
  } catch (error) { record.errors.push(`Final job inspection: ${error.message}`); }
  await stopHelper(run, run.owner, 'owner', status);
  try {
    const refs = [...run.identities.values()];
    if (refs.length) {
      status.jobIdentitiesGone = Boolean(await poll(Math.min(run.deadline - 6_000, Date.now() + 2_000), async () => {
        const facts = await observe(run, refs.map(({ pid }) => pid));
        status.afterClose = facts;
        return refs.every((ref) => processStatus(ref, facts.find(({ pid }) => pid === ref.pid)) === 'gone');
      }));
    }
  } catch (error) { record.errors.push(`Independent job cleanup: ${error.message}`); }
  try { await verifyQuietWriter(run, status); }
  catch (error) { record.errors.push(`Writer cleanup: ${error.message}`); }
  await stopHelper(run, run.observer, 'observer', status);
  status.verified = (!run.owner || status.ownerExited) && (!run.observer || status.observerExited) &&
    (!run.workerRequested || Boolean(status.ownerClosed && status.jobIdentitiesGone &&
      record.traces.beforeClose?.complete && status.writerStoppedGrowing &&
      (record.writerInJob !== true || status.writerExitVerified)));
  if (!status.verified) record.errors.push('Cleanup could not be fully verified');
  const runner = run.dirs?.evidence && read(join(run.dirs.evidence, RETURN_FILE));
  record.runnerReturn = runner ? {
    exit: Number.isInteger(runner.exit) ? runner.exit : null,
    elapsedMs: Number.isFinite(runner.elapsedMs) ? runner.elapsedMs : null,
    stoppedOnDeadline: runner.stoppedOnDeadline === true,
    stdioDrained: runner.stdioDrained === true,
  } : null;
  if (run.dirs && record.mode === 'fake' && status.verified) {
    for (const dir of [run.dirs.repo, run.dirs.evidence].filter(Boolean)) await removeTempTree(dir);
  }
}

export async function main(argv, env = process.env) {
  const startedAt = Date.now();
  const record = {
    startedAt, case: 'worker-death', limits: { starts: LIMIT_STARTS, milliseconds: LIMIT_MS, reservedCleanupMs: CLEANUP_RESERVE_MS },
    clock: { uncertaintyMs: CLOCK_MARGIN_MS, stable: true,
      basis: 'UTC, FILETIME rounded down to milliseconds. Wall-clock adjustments and trace delivery latency can affect attribution.' },
    starts: { helpers: 0, compilers: 0, members: 0 }, writerInJob: 'unknown',
    executables: { node: { path: process.execPath, version: process.version } },
    traces: {}, pipes: {}, tree: [], cleanup: {}, verdict: { outcome: 'inconclusive' }, errors: [],
  };
  const run = { record, deadline: startedAt + LIMIT_MS, clockOffset: clockOffset(), identities: new Map() };
  const publish = () => {
    record.finishedAt = Date.now();
    record.confirmedStarts = starts(record);
    try {
      const path = join(run.dirs?.root ?? trialRoot('fake', tmpdir()), 'survival.json');
      writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
      console.log(path);
    } catch (error) {
      record.errors.push(`Record publication: ${error.message}`);
      console.error(JSON.stringify(record, null, 2));
    }
  };
  let unlock;
  const watchdog = setTimeout(() => {
    record.errors.push('Whole-program deadline expired during trial or cleanup');
    publish();
    process.exit(1); // The controller pipe closes the owned job. The writer has a separate expiry.
  }, LIMIT_MS);
  try {
    const { mode, fixtureParent } = parseTrialArgs(argv, env);
    record.mode = mode;
    console.log(mode === 'fake' ? 'Fake trial is free and spends no quota.' : 'Paid trial starts real Codex once and spends quota.');
    if (process.platform !== 'win32') throw new Error('The worker-death trial requires Windows');
    const parent = mode === 'paid' ? paidFixtureParent(fixtureParent, env) : tmpdir();
    unlock = acquireTrialLock();
    run.dirs = { root: trialRoot(mode, parent) };
    makeTrialTrees(run.dirs);
    const command = env.ComSpec || join(env.SystemRoot, 'System32', 'cmd.exe');
    record.executables.command = { path: command, windowsRelease: release() };
    record.executables.helper = {
      path: join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), requiredVersion: '5.1',
    };
    const codex = mode === 'paid' ? paidCodex() : undefined;
    await measure(run, codex, trialProfile(mode));
  } catch (error) {
    record.errors.push(error.message);
  } finally {
    try { decide(run); }
    catch (error) { record.errors.push(`Verdict: ${error.message}`); }
    try { await cleanup(run); }
    catch (error) { record.errors.push(`Cleanup: ${error.message}`); }
    if (starts(record) > LIMIT_STARTS) record.errors.push('Observed starts exceeded the trial limit');
    if (!run.owner || record.cleanup.verified ||
        (record.cleanup.ownerExited && !run.resumeAt)) {
      try { unlock?.(); }
      catch (error) { record.errors.push(`Trial lock release: ${error.message}`); }
    }
    clearTimeout(watchdog);
    publish();
  }
  return record.errors.length === 0 && record.verdict.outcome !== 'inconclusive' ? 0 : 1;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
