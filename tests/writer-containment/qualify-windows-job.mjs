/** OW-098 D59: Run the Windows writer qualification and publish its evidence. */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createQualificationRoot } from '../codex-survival/qualification-root.mjs';
import { launchProcessObserver } from '../codex-survival/owned-job.mjs';
import { removeTempTree } from '../temp-tree.mjs';
import { artifacts, closeRun, collectCase, plainRound, timing, timings } from './windows-job-cases.mjs';
import { CASES, verdict } from './windows-job-facts.mjs';
import { awaitFact, buildFixture } from './windows-job-roles.mjs';

const PLANNED = { fixture: 1, observers: 10, chain: 10, 'same-name': 8, 'birth-race': 9, 'cannot-end': 6,
  'worker-death': 4, 'worker-death-during-settle': 6, 'leaked-handle': 5, refusals: 9, nested: 5, load: 47 };
const LIMIT_MS = 179_000;

function command(argv) {
  if (process.platform !== 'win32' || process.env.NODE_TEST_CONTEXT || process.env.LLM_BRIDGE_TEST_TMP) {
    throw new Error('Use an ordinary Windows terminal outside npm test');
  }
  if (argv.length === 0) return CASES;
  if (argv.length === 2 && argv[0] === '--case' && CASES.includes(argv[1])) return [argv[1]];
  throw new Error(`Usage: qualify-windows-job.mjs [--case ${CASES.join('|')}]`);
}

async function main() {
  const requested = command(process.argv.slice(2));
  const combined = requested.length === CASES.length;
  const startedAt = Date.now();
  const deadline = startedAt + LIMIT_MS;
  const { root, makeTree } = createQualificationRoot('ow098-d59-');
  const output = join(root, 'qualification.json');
  const report = { platform: process.platform, node: process.version, startedAt, requested, cases: {}, runs: [],
    limits: { wallMs: LIMIT_MS, starts: 120, simultaneous: 12, childLifetimeMs: 40_000 }, planned: PLANNED,
    observers: [] };
  const save = () => writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const finish = (error) => {
    if (error) report.error = error;
    for (const name of requested) {
      report.cases[name] ??= { status: 'UNKNOWN', reason: report.error || 'Case did not run' };
      const { status, reason } = report.cases[name];
      console.log(`${status} ${name}${reason ? ` - ${reason}` : ''}`);
    }
    report.finishedAt = Date.now();
    save();
    console.log(output);
    if (report.error || Object.values(report.cases).some(({ status }) => status !== 'PASS')) process.exitCode = 1;
  };
  const watchdog = setTimeout(() => {
    finish('Qualification exceeded its absolute deadline');
    process.exit(1);
  }, LIMIT_MS);
  let observer, observerExpiry, dll;
  const fixture = makeTree('fixture-');

  async function closeObserver() {
    if (!observer) return;
    const active = observer;
    observer = null;
    try { await active.close(); }
    catch (error) {
      active.child.kill();
      report.observers.at(-1).closeError = error.message;
    }
    await awaitFact(Date.now() + 700, () => active.child.exitCode !== null || active.child.signalCode !== null,
      'Observer exit could not be confirmed');
    report.observers.at(-1).exit = { code: active.child.exitCode, signal: active.child.signalCode };
  }

  async function getObserver(needed) {
    if (observer && observerExpiry - Date.now() >= needed + 700) return observer;
    await closeObserver();
    if (report.observers.length === 5 || deadline - Date.now() < needed + 1_000) {
      throw new Error('Remaining observer or wall-clock budget cannot accommodate this case');
    }
    observerExpiry = Math.min(deadline - 500, Date.now() + 38_000);
    observer = launchProcessObserver({ deadline: observerExpiry, cwd: fixture, timeoutMs: 3_000 });
    const row = { pid: observer.child.pid, deadline: observerExpiry };
    report.observers.push(row);
    row.ready = await observer.ready;
    return observer;
  }

  async function one(name, needed = 13_500, plain = false) {
    const active = await getObserver(needed);
    const dir = makeTree(`${name}-`);
    const run = { dir, dll, refs: new Map(), observer: active, observations: [],
      startedAt: Date.now(), deadline: Math.min(Date.now() + needed, observerExpiry - 400) };
    try {
      if (plain) await plainRound(run);
      else await collectCase(name, run);
    } catch (error) {
      run.error = error.message;
    } finally {
      try { await closeRun(run); }
      catch (error) {
        run.cleanupError = error.message;
        run.error ??= error.message;
      }
      const { refs, observer: _observer, child: _child, dll: _dll, ...evidence } = run;
      const row = { name, ...evidence, identities: [...refs.values()], artifacts: artifacts(run), endedAt: Date.now() };
      report.runs.push(row);
      save();
      if (!run.error) await removeTempTree(dir);
    }
    if (run.cleanupError) throw new Error(`${name} cleanup could not be verified. ${run.cleanupError}`);
    return run;
  }

  const assess = (name, run) => { report.cases[name] = verdict(name, run); };
  async function load(first) {
    const bounded = [], plain = [];
    for (let i = 0; i < 5; i++) {
      const sample = i === 0 && first ? first : await one('chain-round', 12_500);
      if (!sample.error) bounded.push(timing(sample));
      const baseline = await one('plain-chain', 3_500, true);
      if (!baseline.error) plain.push(baseline.round);
      await sleep(80);
    }
    const error = bounded.length === 5 && plain.length === 5 ? undefined : 'Incomplete load rounds';
    report.load = { bounded, plain, distribution: timings(bounded, plain), error };
    assess('load', report.load);
  }

  try {
    const planned = Object.values(PLANNED).reduce((sum, count) => sum + count, 0);
    if (planned > report.limits.starts) throw new Error('Planned starts exceed the process budget');
    dll = await buildFixture(fixture, Date.now() + 5_000);
    let first;
    for (const name of requested) {
      if (combined && (name === 'setup' || name === 'clean-end' || name === 'leftovers')) continue;
      if (name === 'load') await load(first);
      else {
        const run = await one(name, name === 'refusals' ? 18_000 : 13_500);
        assess(name, run);
        if (combined && name === 'chain') {
          first = run;
          assess('setup', run);
          assess('clean-end', run);
        }
        if (combined && name === 'same-name') assess('leftovers', run);
      }
      save();
      await sleep(100);
    }
  } catch (error) {
    report.error = error.message;
  } finally {
    try { await closeObserver(); } catch (error) { report.error ??= error.message; }
    clearTimeout(watchdog);
    report.fixture = artifacts({ dir: fixture });
    finish(report.error);
    await removeTempTree(fixture);
  }
}

try { await main(); }
catch (error) { console.error(`REFUSED - ${error.message}`); process.exitCode = 1; }
