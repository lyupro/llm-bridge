/** Counts prune identity launches and checks that confirmed removal uses the collected records. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { prune } from '../../cli/prune.mjs';
import { HEARTBEAT_FILE } from '../../src/home/lib/heartbeat.mjs';
import * as judge from '../../src/home/lib/meta/run-rows.mjs';
import { processIdentity } from '../../src/home/lib/process-identity.mjs';
import { sealProcessStartListing } from '../../src/home/lib/process-start-listing.mjs';
import * as retention from '../../src/home/lib/retention.mjs';
import { countProcessStarts, isolatedCommandTest } from '../process-start-counter.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const HOME_ROOT = fileURLToPath(new URL('../../src/home/', import.meta.url));
const OLD = '2001-01-01T00:00:00.000Z';
const SAMPLED = '2026-07-01T10:20:30.000Z';
const PROJECTS = ['alpha', 'beta', 'gamma'];
const RUN = '2020-07-01_000000_run';

function makeRun(root, project, name, status) {
  const dir = path.join(root, project, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(status), 'utf8');
  fs.writeFileSync(path.join(dir, 'meta.json'), '{"status":"OK"}', 'utf8');
  fs.writeFileSync(path.join(dir, 'events.jsonl'), 'transport\n', 'utf8');
  return dir;
}

function runPrune(root, args, options) {
  return prune([...args, '--json'], {
    runsRootPath: root, homeRoot: HOME_ROOT, isTTY: true, prompt: () => true, ...options,
  });
}

const commandTest = (name, check) => isolatedCommandTest(test, import.meta.url, name, check);
const sample = () => new Map([[process.pid, SAMPLED]]);

function budgetStore(root, finishedPerProject, pids) {
  for (const pid of pids) process.kill(pid, 0);
  for (const project of PROJECTS) {
    makeRun(root, project, RUN, { state: 'abandoned', pid: -1 });
    for (let i = 0; i < finishedPerProject; i += 1) {
      makeRun(root, project, `${RUN}_${i}`, {
        state: 'finished', pid: pids[i % pids.length], process_started_at: OLD,
      });
    }
    if (finishedPerProject) {
      makeRun(root, project, `${RUN}_historical`, {
        state: 'running', pid: pids[0], process_started_at: OLD,
        agent: 'codex', slug: project, repo: root,
      });
    }
  }
}

for (const scope of ['named run', 'project', 'all projects']) {
  for (const force of [false, true]) {
    for (const finished of [0, 4]) {
      const name = `${scope} ${force ? 'confirmed' : 'plan'} with ${finished} finished runs per project uses the expected launches`;
      commandTest(name, async (t, pids) => {
        const calls = countProcessStarts(t, { starts: new Map(pids.map((pid) => [pid, SAMPLED])) });
        const readDir = t.mock.method(fs, 'readdirSync');
        const root = makeTempTree('prune-process-budget-');
        budgetStore(root, finished, pids);
        const run = finished ? `${RUN}_0` : RUN;
        const flags = scope === 'named run' ? ['alpha', run, '--purge']
          : [...(scope === 'project' ? ['alpha'] : ['--all-projects']), '--older-than', '1d'];
        if (force) flags.push('-f');
        readDir.mock.resetCalls();
        const result = await runPrune(root, flags);

        assert.equal(result.exitCode, 0, result.output);
        const payload = JSON.parse(result.output);
        assert.equal(payload.status, force ? 'completed' : 'plan');
        const rowsPerProject = 1 + finished + Number(finished > 0);
        assert.equal(payload.actions.length, scope === 'named run' ? 1
          : rowsPerProject * (scope === 'project' ? 1 : PROJECTS.length));
        if (force) assert.equal(payload.removed.length, payload.actions.length);
        const dirs = PROJECTS.map((project) => path.join(root, project));
        const projectReads = readDir.mock.calls.filter(({ arguments: [dir] }) => dirs.includes(dir));
        // The settlement guard separately looks up canonical names without visiting sibling runs.
        const scans = projectReads.filter(({ arguments: [, options] }) => options?.withFileTypes).length;
        const starts = calls.length;
        assert.deepEqual(calls.map(({ kind }) => kind), finished === 0 ? [] : ['targeted'],
          calls.map(({ stack }) => stack).join('\n'));
        assert.equal(scans, scope === 'all projects' ? 9 : 3);
        t.diagnostic(`Identity launches: ${starts}. Full inventory scans: ${scans}. Settlement name lookups: ${projectReads.length - scans}.`);
      });
    }
  }
}

commandTest('confirmed prune preserves all occupied workers across projects when the sample fails', async (t, pids) => {
  const calls = countProcessStarts(t, {
    starts: new Map(pids.map((pid) => [pid, SAMPLED])), fail: true,
  });
  const root = makeTempTree('prune-failed-command-');
  budgetStore(root, 4, pids);

  const result = await runPrune(root, ['--all-projects', '--older-than', '1d', '-f']);

  assert.deepEqual(calls.map(({ kind }) => kind), ['targeted'], calls.map(({ stack }) => stack).join('\n'));
  assert.equal(result.exitCode, 0, result.output);
  assert.deepEqual(JSON.parse(result.output).removed, PROJECTS.map((project) => path.join(root, project, RUN, 'events.jsonl')));
  for (const project of PROJECTS) {
    for (const suffix of ['_0', '_1', '_2', '_3', '_historical']) {
      assert.equal(fs.existsSync(path.join(root, project, RUN + suffix, 'events.jsonl')), true);
    }
  }
});

commandTest('invalid and gone PIDs and a fresh heartbeat launch nothing even for confirmed prune', async (t) => {
  const calls = countProcessStarts(t, { starts: sample() });
  const root = makeTempTree('prune-cheap-identity-');
  makeRun(root, 'alpha', `${RUN}_invalid`, { state: 'finished', pid: -1 });
  makeRun(root, 'alpha', `${RUN}_gone`, { state: 'finished', pid: 0x7fff_ffff });
  const live = makeRun(root, 'alpha', RUN, { state: 'finished', pid: process.pid, process_started_at: OLD });
  fs.writeFileSync(path.join(live, HEARTBEAT_FILE), '', 'utf8');

  const result = await runPrune(root, ['alpha', '--older-than', '1d', '-f']);

  assert.equal(result.exitCode, 0, result.output);
  assert.equal(JSON.parse(result.output).removed.length, 2);
  assert.equal(fs.existsSync(path.join(live, 'events.jsonl')), true);
  assert.equal(calls.length, 0);
  assert.equal(processIdentity({ pid: process.pid, process_started_at: SAMPLED }), 'alive');
  assert.equal(calls.length, 1);
});

async function checkSharedObservation(t, source) {
  const outsidePid = 0x7fff_fffe;
  const lookup = (pid) => processIdentity({ pid, process_started_at: SAMPLED, kill: () => {} });
  let duringSample;
  const calls = countProcessStarts(t, {
    starts: new Map([...sample(), [outsidePid, SAMPLED]]),
    fail: source === 'failed',
    onStart() {
      if (source === 'targeted') duringSample = lookup(process.pid);
    },
  });
  if (source === 'listing') assert.equal(lookup(process.pid), 'alive');
  if (source === 'sealed') sealProcessStartListing();

  const root = makeTempTree('prune-identity-observation-');
  const status = { state: 'finished', pid: process.pid };
  const kept = [
    makeRun(root, 'alpha', `${RUN}_matching`, { ...status, process_started_at: '2026-07-01T10:20:31.000Z' }),
    makeRun(root, 'alpha', `${RUN}_legacy`, { ...status, started_at: '2026-07-01T10:20:00.000Z' }),
    makeRun(root, 'alpha', `${RUN}_unknown`, { ...status, pid: process.ppid, process_started_at: OLD }),
    makeRun(root, 'alpha', `${RUN}_earlier_holder`, {
      ...status, state: 'running', process_started_at: '2026-07-01T10:21:30.000Z',
    }),
  ];
  const foreign = makeRun(root, 'alpha', `${RUN}_foreign`, { ...status, process_started_at: OLD });

  const result = await runPrune(root, ['alpha', '--older-than', '1d', '-f']);

  assert.equal(result.exitCode, 0, result.output);
  const observed = source === 'targeted' || source === 'listing';
  assert.deepEqual(JSON.parse(result.output).removed, observed ? [path.join(foreign, 'events.jsonl')] : []);
  if (!observed) kept.push(foreign);
  for (const dir of kept) assert.equal(fs.existsSync(path.join(dir, 'events.jsonl')), true);
  assert.equal(lookup(process.pid), observed ? 'alive' : 'unverified');
  assert.equal(lookup(outsidePid), source === 'listing' ? 'alive' : 'unverified');
  if (source === 'targeted') assert.equal(duringSample, 'unverified');
  assert.equal(calls.length, source === 'sealed' ? 0 : 1);
}

for (const source of ['targeted', 'listing', 'sealed', 'failed']) {
  commandTest(`${source} prune observation preserves recorded start tolerance and legacy grace per run`,
    (t) => checkSharedObservation(t, source));
}

commandTest('confirmation cannot apply a sampled start to a replacement worker with the same PID', async (t) => {
  const calls = countProcessStarts(t, { starts: sample() });
  const root = makeTempTree('prune-replaced-identity-');
  const status = { state: 'finished', pid: process.pid, process_started_at: OLD };
  const dir = makeRun(root, 'alpha', RUN, status);
  const replacement = new Date(Date.parse(SAMPLED) + 60_000).toISOString();
  let confirmed = false;

  const result = await runPrune(root, ['alpha', RUN, '--purge', '-f'], {
    prompt() {
      confirmed = true;
      fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({
        ...status, process_started_at: replacement,
      }), 'utf8');
      return true;
    },
  });

  assert.equal(confirmed, true);
  assert.equal(result.exitCode, 1, result.output);
  assert.deepEqual(JSON.parse(result.output).removed, []);
  assert.equal(fs.existsSync(dir), true);
  assert.equal(calls.length, 1);
});

commandTest('a heartbeat written during confirmation protects the target without another sample', async (t) => {
  const calls = countProcessStarts(t, { starts: sample() });
  const root = makeTempTree('prune-recheck-heartbeat-');
  const dir = makeRun(root, 'alpha', RUN, {
    state: 'finished', pid: process.pid, process_started_at: OLD,
  });

  const result = await runPrune(root, ['alpha', RUN, '--purge', '-f'], {
    prompt() {
      fs.writeFileSync(path.join(dir, HEARTBEAT_FILE), '', 'utf8');
      return true;
    },
  });

  assert.equal(result.exitCode, 1, result.output);
  assert.equal(JSON.parse(result.output).status, 'failed');
  assert.equal(fs.existsSync(dir), true);
  assert.equal(calls.length, 1);
});

commandTest('new directories and changed PIDs during the sample cannot borrow a batch observation', async (t) => {
  const root = makeTempTree('prune-uncollected-identity-');
  const status = { state: 'finished', pid: process.pid, process_started_at: OLD };
  const eligible = makeRun(root, 'alpha', `${RUN}_eligible`, status);
  const changed = makeRun(root, 'alpha', `${RUN}_changed`, { ...status, pid: process.ppid });
  const uncollected = path.join(root, 'alpha', `${RUN}_new`);
  const calls = countProcessStarts(t, {
    starts: sample(),
    onStart() {
      makeRun(root, 'alpha', path.basename(uncollected), status);
      fs.writeFileSync(path.join(changed, 'status.json'), JSON.stringify(status), 'utf8');
    },
  });

  const result = await runPrune(root, ['alpha', '--older-than', '1d', '-f']);

  assert.equal(result.exitCode, 0, result.output);
  assert.deepEqual(JSON.parse(result.output).removed, [path.join(eligible, 'events.jsonl')]);
  for (const dir of [changed, uncollected]) assert.equal(fs.existsSync(path.join(dir, 'events.jsonl')), true);
  assert.equal(calls.length, 1);
});

for (const keep of [undefined, 0, 'false', null]) {
  commandTest(`keep=${JSON.stringify(keep)} cannot authorize planning or execution`, async () => {
    const root = makeTempTree('prune-explicit-keep-');
    const dir = makeRun(root, 'alpha', RUN, { state: 'finished', pid: -1 });
    const home = { judge: { ...judge }, retention };
    const flags = ['alpha', RUN, '--purge', '-f'];
    const decision = keep === undefined ? {} : { keep };
    home.judge.projectRunRows = (...args) => judge.projectRunRows(...args).map((row) => {
      const { keep: ignored, ...rest } = row;
      return { ...rest, ...decision };
    });
    const planning = await runPrune(root, flags, { home, prompt: () => assert.fail('planned deletion') });
    assert.equal(planning.exitCode, 1, planning.output);
    assert.match(JSON.parse(planning.output).error, /may still be alive/);
    assert.equal(fs.existsSync(dir), true);
    for (const scope of ['alpha', '--all-projects']) {
      const broad = await runPrune(root, [scope, '--older-than', '1d', '-f'], {
        home, prompt: () => assert.fail('planned deletion'),
      });
      assert.equal(broad.exitCode, 0, broad.output);
      assert.deepEqual(JSON.parse(broad.output).actions, []);
      assert.equal(fs.existsSync(dir), true);
    }

    home.judge.projectRunRows = judge.projectRunRows;
    home.judge.createPruneSnapshot = (projects) => ({
      ...judge.createPruneSnapshot(projects), recheckRun: () => decision,
    });
    const execution = await runPrune(root, flags, { home });
    assert.equal(execution.exitCode, 1, execution.output);
    assert.equal(JSON.parse(execution.output).status, 'failed');
    assert.deepEqual(JSON.parse(execution.output).removed, []);
    assert.equal(fs.existsSync(dir), true);
  });
}
