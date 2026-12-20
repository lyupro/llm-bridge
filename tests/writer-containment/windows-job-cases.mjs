/** OW-098 D59: Collect bounded, independently observed Windows job case evidence. */
import { readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { awaitFact, read, record, startChain, startNative, startOuter, startWorker } from './windows-job-roles.mjs';
import { distribution, sameProcess } from './windows-job-facts.mjs';

const millis = (time) => Number(BigInt(time) / 10_000n - 11_644_473_600_000n);
const stamp = (line) => Number(line.split(' ').at(-1));
const io = (run, labels) => readdirSync(run.dir).filter((file) => file.endsWith('.writes.log') &&
  (!labels || labels.includes(file.slice(0, -11))))
  .flatMap((file) => readFileSync(join(run.dir, file), 'utf8').trim().split(/\r?\n/).filter(Boolean))
  .sort((a, b) => stamp(a) - stamp(b));
const signal = (run, name, data = { release: true }) => record(run.dir, name, data);
const get = (run, name) => read(run.dir, name);
const until = (run, reader, message, ms = 6_000) =>
  awaitFact(Math.min(run.deadline - 150, Date.now() + ms), reader, message);
const fact = (run, name, ms) => until(run, () => {
  const failure = get(run, name + '.failure') || get(run, name + '.error');
  if (failure) throw new Error(failure.message);
  return get(run, name);
}, `Missing ${name}`, ms);
const exactId = ({ pid, created }) => ({ pid, created });

async function observe(run, refs) {
  if (refs.length === 0) return [];
  const at = Date.now();
  const facts = await run.observer.observe(refs.map(({ pid }) => pid));
  const values = facts.map((fact, i) => {
    const ref = refs[i];
    let state = 'unknown';
    if (fact.status === 'absent' || (ref.created && fact.created && !sameProcess(ref, fact))) state = 'gone';
    else if (sameProcess(ref, fact) || (fact.created && ref.launchAt && millis(fact.created) >= ref.launchAt - 32)) {
      state = fact.status === 'exited' ? 'gone' : fact.status;
    }
    return { ref, fact, state, at };
  });
  run.observations.push({ at, values });
  return values;
}

async function pin(run, name, launchKey = `${name}.start`) {
  const launch = await fact(run, launchKey);
  const [sample] = await run.observer.observe([launch.pid]);
  run.observations.push({ launch, sample });
  const earliest = launchKey === 'mid.entered' ? get(run, 'cmd.start').at : launch.at;
  if (sample.status !== 'alive' || millis(sample.created) < earliest - 32 ||
    millis(sample.created) > Date.now() + 32) throw new Error(`Could not independently pin ${name}`);
  const id = { ...exactId(sample), label: name, command: launch.command || launch.executable, parent: launch.parent };
  run.refs.set(name, id);
  return id;
}

async function waitGone(run, refs, ms) {
  return until(run, async () => {
    const states = await observe(run, refs);
    return states.every((item) => item.state === 'gone') && states;
  }, 'Fixture exits could not be independently confirmed', ms);
}

async function launchWorker(run, scenario, mode = 'normal') {
  run.child = mode === 'nested' ? startOuter(run.dir, run.deadline, run.dll) :
    startWorker(run.dir, run.deadline, mode, run.dll, scenario);
  run.worker = await pin(run, 'worker');
  const entered = await fact(run, 'worker.entered');
  if (entered.pid !== run.worker.pid || entered.parent !== run.worker.parent) throw new Error('Worker launch identity differs');
  return run.worker;
}

async function enroll(run, scenario, mode) {
  if (!run.worker) await launchWorker(run, scenario, mode);
  signal(run, 'grant', { worker: exactId(run.worker), other: run.observer.child.pid });
  const reply = await until(run, () => get(run, 'setup') || get(run, 'setup-refusal'), 'Missing setup answer');
  if (reply.message) {
    run.setupRefusal = reply;
    throw new Error(reply.message);
  }
  run.setup = reply;
  [run.helperAfter] = await observe(run, [reply.helper]);
  return reply;
}

async function probe(run, label, refs) {
  startNative(run.dir, run.deadline, label, 'probe', run.dll, {
    owner: exactId(run.worker), handle: run.setup.result.handle, targets: refs.map(exactId),
  });
  const values = await until(run, () => {
    const failure = get(run, `${label}.failure`);
    if (failure) throw new Error(failure.message);
    return get(run, `${label}.result`);
  }, `Missing ${label} membership observations`);
  const exit = await fact(run, `${label}.exit`);
  if (exit.code !== 0 || !Array.isArray(values) || values.length !== refs.length) {
    throw new Error(`Incomplete ${label} membership observations`);
  }
  return values;
}

function requestSettle(run, graceMs, budget = 4_000) {
  const deadline = Math.min(run.deadline - 400, Date.now() + budget);
  signal(run, 'settle', { deadline, graceMs });
  run.settleDeadline = deadline;
  return deadline;
}

async function settle(run, graceMs = 80, budget) {
  const deadline = requestSettle(run, graceMs, budget);
  const response = await awaitFact(deadline + 250, () => get(run, 'settled') || get(run, 'settle-refusal'), 'Missing settle answer');
  if (response.message) {
    run.settleRefusal = response;
    throw new Error(response.message);
  }
  run.settle = response;
  [run.settleHelperAfter] = await observe(run, [response.helper]);
}

async function chainRound(run, { detailed, plain = false }) {
  const start = Date.now();
  if (plain) startChain(run.dir, run.deadline);
  else signal(run, 'work');
  const refs = [await pin(run, 'cmd'), await pin(run, 'mid', 'mid.entered'), await pin(run, 'leaf')];
  const [cmd, mid, leaf] = refs;
  const leafEntered = await fact(run, 'leaf.entered');
  if (cmd.pid !== mid.parent || leaf.parent !== mid.pid || leafEntered.pid !== leaf.pid ||
    leafEntered.parent !== mid.pid || (run.worker && cmd.parent !== run.worker.pid)) throw new Error('Chain ancestry differs');
  const first = await observe(run, refs);
  if (detailed) {
    const [enrollment, ...before] = await probe(run, 'chain-before', [run.worker, ...refs]);
    run.enrollment = enrollment;
    run.chain = { before: first.map((value, i) => ({ ...value, ...before[i] })) };
  }
  signal(run, 'close-chain');
  const pipes = await fact(run, 'pipes');
  const parentsGone = (await waitGone(run, [cmd, mid], 900)).every((item) => item.state === 'gone');
  const [living] = await observe(run, [leaf]);
  if (detailed) {
    const [after] = await probe(run, 'chain-after', [leaf]);
    Object.assign(run.chain, { pipes, parentsGone, after: { ...living, ...after } });
  }
  const stats = { chain: first.every((item) => item.state === 'alive') && living.state === 'alive' &&
    parentsGone && pipes.code === 0 && !pipes.signal && Boolean(pipes.stdout && pipes.stderr && pipes.stdin),
  processStarts: 3, wallMs: Date.now() - start };
  signal(run, 'end-writer');
  await fact(run, 'leaf.natural');
  run.after = await waitGone(run, [leaf], 900);
  if (!plain) await settle(run, 450);
  return stats;
}

async function beginWriters(run, labels) {
  signal(run, 'work');
  const refs = [];
  for (const name of labels) refs.push(await pin(run, name));
  await until(run, () => labels.every((key) => io(run, [key]).length), 'Writers never wrote');
  run.before = await observe(run, refs);
  const before = io(run).length;
  const individual = labels.map((label) => io(run, [label]).length);
  await sleep(120);
  run.writes = { before, grew: labels.every((label, index) => io(run, [label]).length > individual[index]) };
  return refs;
}

async function finishWrites(run, refs) {
  run.after = await waitGone(run, refs, 1_450);
  const rows = io(run);
  const last = rows.length ? stamp(rows.at(-1)) : null;
  await sleep(160);
  Object.assign(run.writes, { after: rows.length, later: io(run).length, last });
}

async function workerDeath(run, name) {
  const [writer] = await beginWriters(run, ['writer']);
  let helper = null;
  if (name === 'leaked-handle') {
    startNative(run.dir, run.deadline, 'holder', 'holder', run.dll,
      { owner: exactId(run.worker), handle: run.setup.result.handle });
    const ready = await fact(run, 'holder.ready');
    if (ready.outside !== true) throw new Error('Leaked handle holder ended up inside the job');
    helper = await pin(run, 'holder');
  }
  if (name === 'worker-death-during-settle') {
    requestSettle(run, 2_200, 6_000);
    helper = await pin(run, 'settle-helper');
    run.pinned = await fact(run, 'settle-helper.pinned', 3_800);
    if (run.pinned.pid !== helper.pid || run.pinned.at >= run.settleDeadline) {
      throw new Error('Temporary duplicate was not witnessed on the pinned helper');
    }
  }
  const prior = await observe(run, helper ? [writer, helper] : [writer]);
  run.beforeKill = prior;
  if (prior.some((item) => item.state !== 'alive')) throw new Error('Fixture ended before worker termination');
  const killedAt = Date.now();
  if (!run.child.kill('SIGKILL')) throw new Error('Could not signal the original worker handle');
  run.workerExit = await fact(run, 'worker.exit', 500);
  await waitGone(run, [run.worker], 500);
  if (helper) {
    const sampled = await observe(run, [writer, helper]);
    run.overlap = { writer: sampled[0].state, helper: sampled[1].state, at: Date.now() };
    if (name === 'leaked-handle') {
      const before = io(run).length;
      await sleep(170);
      run.writes.retained = io(run).length > before;
      signal(run, 'holder-release');
      run.helperEnd = await fact(run, 'holder.exit', 1_500);
    } else {
      const [ended] = await waitGone(run, [helper], Math.max(50, run.settleDeadline - Date.now() + 250));
      run.helperEnd = { at: ended.at, fact: ended.fact };
    }
  }
  await finishWrites(run, [writer]);
  run.deathDelayMs = run.after[0].at - killedAt;
  run.lastWriteRelativeMs = run.writes.last === null ? null : run.writes.last - killedAt;
}

async function race(run) {
  const refs = await beginWriters(run, ['writer']);
  const births = () => readdirSync(run.dir).filter((file) => /^birth-\d+\.start\.json$/.test(file))
    .map((file) => get(run, file.slice(0, -5))).filter(Boolean);
  const countBefore = births().length;
  await settle(run, 150);
  const countAfter = births().length;
  const afterReply = get(run, 'settle-helper.exit')?.at;
  await sleep(350);
  const subsequent = births();
  run.race = { countBefore, countAfter, births: subsequent,
    late: subsequent.filter(({ at }) => at > afterReply).length };
  const birthIdentities = subsequent.map(({ pid, at }) => run.settle.result.terminated.find((item) =>
    item.pid === pid && millis(item.created) >= at - 32) ?? { pid, launchAt: at });
  run.after = await observe(run, [...refs, ...birthIdentities]);
  if (run.settle.result.status === 'empty' && afterReply == null) throw new Error('Unconfirmed settle exit time');
}

export async function collectCase(name, run) {
  if (name === 'refusals') {
    await launchWorker(run, 'setup', 'refusals');
    signal(run, 'grant', { worker: exactId(run.worker), other: run.observer.child.pid });
    run.refusals = await fact(run, 'refusals', 15_000);
    return;
  }
  if (name === 'nested') {
    await launchWorker(run, 'setup', 'nested');
    signal(run, 'outer-before', exactId(run.worker));
    run.outer = { before: await fact(run, 'outer-before-result') };
    try { await enroll(run, 'setup'); }
    catch (error) {
      if (run.setupRefusal?.helper?.exited?.code !== 65 || !/assign worker \(Win32 \d+\)/.test(error.message)) throw error;
      run.innerRefusal = { stage: 'assign worker', exited: true, reason: error.message };
      return;
    }
    signal(run, 'outer-after', exactId(run.worker));
    run.outer.after = await fact(run, 'outer-after-result');
    [run.enrollment] = await probe(run, 'enrollment', [run.worker]);
    return;
  }
  const family = ['chain', 'chain-round'].includes(name);
  const death = ['worker-death', 'worker-death-during-settle', 'leaked-handle'].includes(name);
  await enroll(run, family ? 'chain' : death ? 'leftovers' : name);
  if (name === 'setup') { [run.enrollment] = await probe(run, 'enrollment', [run.worker]); return; }
  if (family) { run.round = await chainRound(run, { detailed: name === 'chain' }); return; }
  if (death) { await workerDeath(run, name); return; }
  if (name === 'birth-race') { await race(run); return; }
  const labels = name === 'same-name' ? ['writer', 'sibling', 'writer-two'] :
    name === 'leftovers' ? ['writer', 'writer-two'] : name === 'cannot-end' ? ['sibling'] : ['writer'];
  const refs = await beginWriters(run, labels);
  if (name === 'clean-end') {
    signal(run, 'end-writer');
    await fact(run, 'writer.natural');
    run.after = await waitGone(run, refs, 1_000);
    await settle(run, 450);
  } else if (name === 'cannot-end') {
    const restricted = await fact(run, 'sibling.ready');
    run.restriction = { denied: restricted.denied };
    await settle(run, 0, 2_300);
    run.after = await observe(run, refs);
    const expiry = await fact(run, 'sibling.expired', 7_000);
    run.restriction.naturalExpiry = expiry.pid === refs[0].pid;
    run.expired = await waitGone(run, refs, 1_000);
  } else {
    if (name === 'same-name') {
      const [node, powershell] = refs;
      const helper = get(run, 'setup.start');
      run.names = { worker: basename(node.command).toLowerCase() === basename(run.worker.command).toLowerCase(),
        helper: basename(powershell.command).toLowerCase() === basename(helper.command).toLowerCase() };
      run.nameTargets = [node, powershell];
    }
    await settle(run);
    [run.workerAfter] = await observe(run, [run.worker]);
    await finishWrites(run, refs);
  }
}

export async function plainRound(run) {
  run.round = await chainRound(run, { plain: true, detailed: false });
}

export function timing(run) {
  const metrics = (answer) => ({ ...answer.metrics, wallMs: answer.wallMs });
  return { ...run.round, setup: metrics(run.setup), settle: metrics(run.settle) };
}

export function timings(bounded, plain) {
  return Object.fromEntries(['setup', 'settle', 'chain', 'plain'].map((key) => {
    const group = key === 'plain' ? plain : bounded;
    const rows = ['setup', 'settle'].includes(key) ? group.map((row) => row[key]) : group;
    return [key, Object.fromEntries(['wallMs', 'startupMs', 'compileMs', 'nativeMs', 'cpuMs', 'compilerCpuMs', 'peakBytes', 'processStarts']
      .filter((field) => rows.length && rows.every((row) => Number.isFinite(row[field])))
      .map((field) => [field, distribution(rows.map((row) => row[field]))]))];
  }));
}

export async function closeRun(run) {
  signal(run, 'close-chain');
  signal(run, 'end-writer');
  signal(run, 'holder-release');
  signal(run, 'release');
  const refs = [...run.refs.values()];
  if (refs.length) run.cleanup = await waitGone(run, refs, Math.max(1_400, run.deadline - Date.now()));
  signal(run, 'outer-release');
  if (run.child) await until(run, () => run.child.exitCode !== null || run.child.signalCode !== null,
    'Original child did not exit', 1_600);
  const launches = readdirSync(run.dir).filter((file) => file.endsWith('.start.json'))
    .map((file) => get(run, file.slice(0, -5))).filter(Boolean);
  if (launches.length) await until(run, async () => {
    const pids = [...new Set(launches.map(({ pid }) => pid))];
    const samples = await run.observer.observe(pids);
    run.finalStarts = samples;
    return samples.every((sample) => ['absent', 'exited'].includes(sample.status));
  }, 'Could not confirm all launched fixtures ended', 1_500);
}

export function artifacts(run) {
  const logs = io(run);
  const records = Object.fromEntries(readdirSync(run.dir).filter((name) => name.endsWith('.json'))
    .map((name) => [name, get(run, name.slice(0, -5))]));
  return { records, writes: logs };
}
