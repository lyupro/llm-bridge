/** OW-098 D57: Qualify Windows ownership with free writers and independent process observations. */
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { removeTempTree } from '../temp-tree.mjs';
import { launchOwnedJob, launchProcessObserver } from './owned-job.mjs';
import { createQualificationRoot } from './qualification-root.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const FIXTURE = fileURLToPath(new URL('./ownership-fixture.mjs', import.meta.url));
const TREE = ['worker', 'child', 'grandchild'];
const CASES = ['worker-only', 'close', 'observer-death', 'observer-death-suspended', 'helper-death', 'expiry', 'arguments'];
const ARGS = ['two words', 'a "quoted" word', 'Кириллица', '', 'trailing slash \\', 'slash before \\"'];
const LIMIT_MS = 120_000;
const LIMIT_STARTS = 60;

export function verdict(checks) {
  if (checks.includes(false)) return 'fail';
  return checks.length && [...checks].every((check) => check === true) ? 'pass' : 'unknown';
}

function read(dir, name, json = true) {
  try {
    const content = readFileSync(join(dir, name), 'utf8');
    return json ? JSON.parse(content) : content;
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

function writes(dir, role) {
  const contents = read(dir, `${role}.log`, false);
  if (contents === null) return 0;
  const lines = contents.endsWith('\n') ? contents.slice(0, -1).split('\n') : [];
  return lines.length && lines.every((line, index) => line === String(index + 1)) ? lines.length : null;
}

function sameWriting(first, second, roles, growing) {
  const checks = roles.map((role) => {
    const a = first[role]?.writes;
    const b = second[role]?.writes;
    if (a == null || b == null) return null;
    return growing ? a > 0 && b > a : b === a;
  });
  return checks.includes(false) ? false : checks.includes(null) ? null : true;
}

function check(run, name, value) {
  run.row.observations.push({ at: Date.now(), check: name, value });
}

function remember(run, role, pid, requestedAt, reportedCreation) {
  if (!Number.isInteger(pid) || pid <= 0 || run.refs[role]) return;
  run.refs[role] = { pid, requestedAt, reportedCreation };
}

function harvest(run) {
  for (const [role, parent] of [['child', 'worker'], ['grandchild', 'child'], ['late', 'worker']]) {
    const launch = read(run.dir, `${role}.launch.json`);
    if (launch && launch.parent === run.refs[parent]?.pid && Number.isSafeInteger(launch.requestedAt)) {
      remember(run, role, launch.pid, launch.requestedAt);
    }
  }
}

export function processStatus(ref, fact) {
  if (!ref || !fact || fact.pid !== ref.pid || fact.status === 'unknown') return 'unknown';
  if (ref.created) return fact.created !== ref.created || fact.status === 'exited' ? 'gone' : fact.status;
  if (!fact.created || (ref.reportedCreation && ref.reportedCreation !== fact.created)) return 'unknown';
  const creationMs = Number(BigInt(fact.created) / 10_000n - 11_644_473_600_000n);
  if (creationMs < ref.requestedAt - 32 || creationMs > Date.now() + 32) return 'unknown';
  ref.created = fact.created;
  return fact.status === 'exited' ? 'gone' : fact.status;
}

async function sample(run, roles) {
  harvest(run);
  const pids = [...new Set(roles.map((role) => run.refs[role]?.pid).filter(Boolean))];
  const facts = pids.length ? await run.observer.observe(pids) : [];
  return Object.fromEntries(roles.map((role) => {
    const ref = run.refs[role];
    const fact = facts.find((entry) => entry.pid === ref?.pid);
    return [role, {
      status: processStatus(ref, fact), pid: ref?.pid ?? null, created: ref?.created ?? null,
      writes: writes(run.dir, role), entered: read(run.dir, `${role}.entered.json`), os: fact ?? null,
    }];
  }));
}

async function poll(run, label, roles, test, until) {
  let facts;
  do {
    facts = await sample(run, roles);
    if (test(facts)) break;
    await sleep(Math.min(75, Math.max(0, until - Date.now())));
  } while (Date.now() < until);
  run.row.observations.push({ at: Date.now(), sample: label, facts });
  return facts;
}

const alive = (facts, roles) => roles.every((role) => facts[role]?.status === 'alive');
const gone = (facts, roles) => roles.every((role) => facts[role]?.status === 'gone');

async function active(run, roles, writers, until) {
  const ready = (facts) => alive(facts, roles) && writers.every((role) => facts[role].writes > 0 &&
    facts[role].entered?.pid === facts[role].pid);
  const first = await poll(run, 'ready', roles, ready, until);
  if (!ready(first)) throw new Error('Missing independent readiness observation');
  await sleep(220);
  const second = await poll(run, 'writing', roles, (facts) => ready(facts) &&
    sameWriting(first, facts, writers, true) === true, until);
  const growth = ready(second) ? sameWriting(first, second, writers, true) : null;
  check(run, 'exact processes alive and writers advanced', growth);
  if (growth !== true) throw new Error('Missing pre-trigger writer progress');
  return second;
}

function newRun(row, makeTree, observer, deadline, roles) {
  const dir = makeTree(`${row.name}-`);
  Object.assign(row, { directory: dir, startedAt: Date.now(), observations: [] });
  return { row, dir, observer, deadline, roles, refs: {}, compilerStarts: 0 };
}

function describeError(run, error) {
  run.row.observations.push({ at: Date.now(), error: error.message });
  check(run, 'complete observations', null);
}

async function cleanup(run, writers) {
  const cutoff = Math.min(Date.now() + 3_000, run.deadline - 500);
  try {
    const after = await poll(run, 'cleanup', run.roles, (facts) => gone(facts, run.roles), cutoff);
    const states = Object.values(after).map((fact) => fact.status);
    check(run, 'all exact processes ended', states.includes('alive') ? false : states.includes('unknown') ? null : true);
    if (!gone(after, run.roles)) {
      run.row.survivors = Object.fromEntries(Object.entries(after).filter(([, fact]) => fact.status !== 'gone'));
      return;
    }
    await sleep(220);
    const final = await poll(run, 'quiet after exit', run.roles, () => true, Date.now());
    check(run, 'files stayed quiet after cleanup', sameWriting(after, final, writers, false));
    await removeTempTree(run.dir);
    run.row.removed = true;
  } catch (error) {
    describeError(run, error);
    run.row.survivors = Object.fromEntries(run.roles.map((role) => [role, run.refs[role] ?? { status: 'unknown' }]));
  }
}

function finish(run) {
  run.row.finishedAt = Date.now();
  run.row.starts = Object.keys(run.refs).length + run.compilerStarts;
  run.row.possibleAdditionalStarts = run.roles.length - Object.keys(run.refs).length +
    Number(run.roles.includes('helper') && run.compilerStarts === 0);
  run.row.verdict = verdict(run.row.observations.filter((item) => 'check' in item).map((item) => item.value));
}

function fixtureArgs(run, role, shape, expiry, args = []) {
  return [FIXTURE, run.dir, String(expiry), role, shape, ...args];
}

async function observerChild(dir, deadline, workerArgs, suspended) {
  if (!process.connected) throw new Error('Observer requires a controller IPC pipe');
  const owner = launchOwnedJob({ cwd: dir, deadline, timeoutMs: 6_000 });
  process.on('disconnect', () => owner.child.stdin.destroy());
  process.send({ helperPid: owner.child.pid });
  const ready = await owner.ready;
  process.send({ ready });
  const worker = await owner.start(process.execPath, workerArgs, dir);
  process.send({ worker });
  if (!suspended) await owner.resume();
  process.send({ armed: true });
}

function startObserver(run, deadline, args, suspended, requestedAt) {
  const child = spawn(process.execPath, [SCRIPT, '--observer', run.dir, String(deadline), JSON.stringify(args),
    String(suspended)], { cwd: run.dir, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
  remember(run, 'observer', child.pid, requestedAt);
  child.on('error', (error) => { run.error = error.message; });
  child.on('message', (message) => {
    if (message.helperPid) remember(run, 'helper', message.helperPid, requestedAt);
    if (message.ready) run.compilerStarts = message.ready.compilerStarts;
    if (message.worker) remember(run, 'worker', message.worker.pid, requestedAt, message.worker.created);
    if (message.armed) run.armed = true;
    if (message.error) run.error = message.error;
  });
  return child;
}

function hardKill(child) {
  if (!child.kill('SIGKILL')) throw new Error('Hard termination through the original child handle failed');
}

async function closeSampler(observer, directory, record) {
  try { await observer.close(); } catch { observer.child.kill('SIGKILL'); }
  const until = Date.now() + 500;
  while (observer.child.exitCode === null && observer.child.signalCode === null && Date.now() < until) {
    await sleep(20);
  }
  if ((observer.child.exitCode !== null || observer.child.signalCode !== null) && record.observerStarts === 2) {
    await removeTempTree(directory);
  } else {
    observer.child.kill('SIGKILL');
    record.error ??= 'Sampler shutdown or compiler cleanup could not be confirmed';
    record.samplerRetained = { directory, pid: observer.child.pid ?? null,
      possibleAdditionalStarts: Number(record.observerStarts !== 2) };
  }
}

async function trial(run) {
  const name = run.row.name;
  const separate = name.startsWith('observer-death');
  const suspended = name === 'observer-death-suspended';
  const writers = suspended ? [] : name === 'arguments' ? ['worker'] : TREE;
  const expiry = Math.min(run.deadline - 650, Date.now() + 14_000);
  const fixtureExpiry = Math.min(run.deadline - 650, Date.now() + 27_000);
  const args = fixtureArgs(run, 'worker', name === 'close' ? 'race' : writers.length === 3 ? 'tree' : 'single',
    fixtureExpiry, name === 'arguments' ? ARGS : []);
  const started = Date.now();
  const readinessCutoff = Math.min(expiry - 1_000, started + 9_000);
  let other, owner;
  try {
    if (separate) {
      other = startObserver(run, expiry, args, suspended, started);
      while (!run.armed && !run.error && Date.now() < readinessCutoff) await sleep(45);
      if (!run.armed) throw new Error(run.error ?? 'Observer did not arm');
    } else {
      owner = launchOwnedJob({ cwd: run.dir, deadline: expiry, timeoutMs: 6_000 });
      remember(run, 'helper', owner.child.pid, started);
      run.compilerStarts = (await owner.ready).compilerStarts;
      const worker = await owner.start(process.execPath, args, run.dir);
      remember(run, 'worker', worker.pid, started, worker.created);
      await owner.resume();
    }
    const baseRoles = run.roles.filter((role) => role !== 'late');
    const before = await active(run, baseRoles, writers, readinessCutoff);
    if (suspended) check(run, 'worker had not executed before observer death', before.worker.entered === null &&
      before.worker.writes === 0);
    if (name === 'arguments') {
      const actual = read(run.dir, 'arguments.json');
      run.row.observations.push({ at: Date.now(), expected: ARGS, actual });
      check(run, 'arguments preserved exactly', actual === null ? null : JSON.stringify(actual) === JSON.stringify(ARGS));
    }
    if (name === 'close') {
      writeFileSync(join(run.dir, 'start-late'), '', 'utf8');
      const racing = await poll(run, 'child in startup', run.roles, (facts) =>
        alive(facts, run.roles) && facts.late.entered?.pid === facts.late.pid, readinessCutoff);
      if (!alive(racing, run.roles) || racing.late.entered?.pid !== racing.late.pid) {
        throw new Error('Missing independent observation of the child in startup');
      }
      check(run, 'new child held in startup at close', racing.late.writes === 0);
    }
    run.row.triggerAt = Date.now();
    if (separate) hardKill(other);
    else if (name === 'helper-death') hardKill(owner.child);
    else if (name === 'worker-only') {
      await owner.killWorker();
      const descendants = ['child', 'grandchild'];
      const cutoff = Math.min(expiry - 500, Date.now() + 3_000);
      const isolated = (facts) => facts.worker.status === 'gone' && alive(facts, ['helper', ...descendants]);
      const firstAfterKill = await poll(run, 'worker alone ended', run.roles, isolated, cutoff);
      await sleep(220);
      const later = await poll(run, 'descendants wrote after worker exit', run.roles, (facts) =>
        isolated(facts) && sameWriting(firstAfterKill, facts, descendants, true) === true, cutoff);
      check(run, 'only worker ended and descendants still wrote', factsOfWorkerOnly(firstAfterKill, later));
      run.row.jobCloseAt = Date.now();
      await owner.close();
    } else if (name === 'expiry') {
      run.row.triggerAt = expiry;
      await sleep(Math.max(0, expiry - Date.now() - 450));
      const near = await poll(run, 'owner before absolute deadline', run.roles, () => true, Date.now());
      check(run, 'owner alive before expiry', alive(near, run.roles) && Date.now() < expiry ? true : null);
      await sleep(Math.max(0, expiry - Date.now()));
      const exit = await poll(run, 'absolute deadline aftermath', run.roles, (facts) =>
        facts.helper.status === 'gone' && owner.child.exitCode !== null,
      Math.min(run.deadline - 500, Date.now() + 2_000));
      check(run, 'helper exited for its deadline', exit.helper.status !== 'gone' || owner.child.exitCode === null
        ? null : owner.child.exitCode === 124);
    } else await owner.close();
    if (suspended) {
      await poll(run, 'suspended worker exit', run.roles, (facts) => gone(facts, run.roles), Date.now() + 2_000);
      check(run, 'suspended worker never executed', read(run.dir, 'worker.entered.json') === null &&
        writes(run.dir, 'worker') === 0);
    }
  } catch (error) {
    describeError(run, error);
    other?.kill('SIGKILL');
    owner?.child.kill('SIGKILL');
  } finally {
    await cleanup(run, [...writers, ...(suspended ? ['worker'] : []), ...(name === 'close' ? ['late'] : [])]);
    finish(run);
  }
}

function factsOfWorkerOnly(before, later) {
  if ([...Object.values(before), ...Object.values(later)].some((fact) => fact.status === 'unknown')) return null;
  const growth = sameWriting(before, later, ['child', 'grandchild'], true);
  const survivorRoles = ['helper', 'child', 'grandchild'];
  return growth === null || before.worker.writes === null || later.worker.writes === null ? null :
    before.worker.status === 'gone' && later.worker.status === 'gone' &&
    alive(before, survivorRoles) && alive(later, survivorRoles) && growth && before.worker.writes === later.worker.writes;
}

async function main() {
  console.log('This qualification starts no Codex and spends no quota.');
  const start = Date.now();
  const deadline = start + LIMIT_MS - 1_000;
  const { root, makeTree } = createQualificationRoot('d57-ownership-');
  const recordPath = join(root, 'qualification.json');
  const record = { startedAt: start, limits: { milliseconds: LIMIT_MS, starts: LIMIT_STARTS },
    compilerAccounting: 'One CodeDOM compiler per successful Windows PowerShell 5.1 Add-Type; failed attempts reserved.',
    cases: [...CASES, 'control'].map((name) => ({ name, verdict: 'unknown', starts: 0, observations: [] })) };
  const publish = () => {
    record.finishedAt = Date.now();
    record.starts = (record.observerStarts ?? 0) + record.cases.reduce((count, row) => count + row.starts, 0);
    writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    console.log(recordPath);
  };
  const watchdog = setTimeout(() => {
    record.error = 'Whole-program deadline expired';
    publish();
    process.exit(1);
  }, LIMIT_MS - (Date.now() - start));
  let observer, samplerDir, control, controlChild, baseline;
  try {
    // At most eight starts per trial, two for the sampler and one for the control.
    if (CASES.length * 8 + 3 > LIMIT_STARTS) throw new Error('Process budget cannot cover the planned cases');
    samplerDir = makeTree('sampler-');
    observer = launchProcessObserver({ deadline, cwd: samplerDir, timeoutMs: 6_000 });
    record.observerStarts = observer.child.pid ? 1 : 0;
    record.observerStarts += (await observer.ready).compilerStarts;
    control = newRun(record.cases.at(-1), makeTree, observer, deadline, ['control']);
    controlChild = spawn(process.execPath, fixtureArgs(control, 'control', 'single', deadline - 650),
      { cwd: control.dir, stdio: 'ignore', windowsHide: true });
    controlChild.on('error', (error) => describeError(control, error));
    remember(control, 'control', controlChild.pid, control.row.startedAt);
    baseline = await active(control, ['control'], ['control'], Date.now() + 3_000);
    for (const row of record.cases.slice(0, -1)) {
      await sleep(1_000);
      if (Date.now() + 19_000 > deadline) throw new Error('Insufficient time to safely start another trial');
      const subjects = ['helper', ...(row.name.startsWith('observer-death') ? ['observer'] : []),
        ...(['arguments', 'observer-death-suspended'].includes(row.name) ? ['worker'] : TREE),
        ...(row.name === 'close' ? ['late'] : [])];
      await trial(newRun(row, makeTree, observer, deadline, subjects));
      if (row.survivors) throw new Error(`Cleanup could not be verified for ${row.name}`);
    }
    const after = await poll(control, 'control after every trial', ['control'], () => true, Date.now());
    check(control, 'same control survived all trials and kept writing', baseline && alive(after, ['control'])
      ? sameWriting(baseline, after, ['control'], true) : after.control.status === 'gone' ? false : null);
  } catch (error) {
    record.error = error.message;
  } finally {
    if (control) {
      if (!control.row.observations.some((item) => item.check === 'same control survived all trials and kept writing')) {
        check(control, 'same control survived all trials and kept writing', null);
      }
      try { hardKill(controlChild); } catch (error) { describeError(control, error); }
      await cleanup(control, ['control']);
      finish(control);
    }
    if (observer) {
      try { await closeSampler(observer, samplerDir, record); } catch (error) {
        record.error ??= error.message;
      }
    }
    clearTimeout(watchdog);
    publish();
  }
  if (record.error || record.cases.some((row) => row.verdict !== 'pass')) process.exitCode = 1;
}

if (resolve(process.argv[1] ?? '') === SCRIPT) {
  if (process.argv[2] === '--observer') {
    const [, , , dir, deadline, args, suspended] = process.argv;
    observerChild(dir, Number(deadline), JSON.parse(args), suspended === 'true').catch((error) => {
      if (process.connected) process.send({ error: error.message }, () => process.exit(1));
      else process.exitCode = 1;
    });
  } else {
    await main();
  }
}
