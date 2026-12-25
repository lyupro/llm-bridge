/** Counts OW-147 identity launches at the subprocess boundary of the project and prune commands. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { projects } from '../../cli/projects.mjs';
import { prune } from '../../cli/prune.mjs';
import { HEARTBEAT_FILE, HEARTBEAT_STALE_MS } from '../../src/home/lib/heartbeat.mjs';
import { countProcessStarts, isolatedCommandTest } from '../process-start-counter.mjs';
import { run, running } from '../runner/attach-fixtures.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const PROJECT = 'sample';
const ORDER = 'OW-147';
const HOME_ROOT = fileURLToPath(new URL('../../src/home/', import.meta.url));
const OLD = '2001-01-01T00:00:00.000Z';
const SAMPLED = '2026-07-01T10:20:30.000Z';

function addFinishedRuns(projectDir) {
  for (const [index, pid] of [process.pid, process.ppid].entries()) {
    process.kill(pid, 0);
    const dir = path.join(projectDir, `finished-${index}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({
      state: 'finished',
      pid,
      order_id: ORDER,
      process_started_at: OLD,
    }), 'utf8');
    fs.writeFileSync(path.join(dir, 'meta.json'), '{"status":"PASS"}', 'utf8');
    if (index === 0) {
      const heartbeat = path.join(dir, HEARTBEAT_FILE);
      const stale = new Date(Date.now() - 2 * HEARTBEAT_STALE_MS);
      fs.writeFileSync(heartbeat, '', 'utf8');
      fs.utimesSync(heartbeat, stale, stale);
    }
  }
}

isolatedCommandTest(test, import.meta.url, 'projects launches no subprocesses for finished runs while prune planning still probes', async (t) => {
  const root = makeTempTree('projects-process-budget-');
  const projectDir = path.join(root, PROJECT);
  fs.mkdirSync(projectDir);
  const options = { runsRootPath: root, homeRoot: HOME_ROOT };

  const calls = countProcessStarts(t, { starts: new Map([[process.pid, SAMPLED], [process.ppid, SAMPLED]]) });

  const counts = [];
  const commands = [['--json'], [PROJECT, '--json'], [PROJECT, '--order', ORDER, '--json'], []];
  for (const finished of [0, 2]) {
    if (finished > 0) addFinishedRuns(projectDir);
    for (const args of commands) {
      const before = calls.length;
      const result = await projects(args, options);
      assert.equal(result.exitCode, 0, result.output);
      if (args[0] === '--json') {
        assert.equal(JSON.parse(result.output)[0].runs, finished);
      } else if (args.includes('--json')) {
        assert.equal(JSON.parse(result.output).length, finished);
      } else {
        assert.match(result.output, /sample/);
      }
      counts.push(calls.length - before);
    }
  }

  const before = calls.length;
  const result = await prune([PROJECT, 'finished-0', '--purge', '--json'], options);
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(JSON.parse(result.output).status, 'plan');
  const pruneLaunches = calls.length - before;
  t.diagnostic(`Project launch counts with 0 and 2 finished runs: ${counts.join(', ')}. Prune plan: ${pruneLaunches}.`);
  assert.ok(pruneLaunches > 0, 'prune must reach the subprocess boundary with the same runs');
  assert.deepEqual(counts, [0, 0, 0, 0, 0, 0, 0, 0]);
});

for (const fail of [false, true]) {
  isolatedCommandTest(test, import.meta.url, `project order history uses one ${fail ? 'failed' : 'successful'} listing`, async (t, pids) => {
    const root = makeTempTree('project-history-budget-');
    const projectDir = path.join(root, PROJECT);
    const calls = countProcessStarts(t, { starts: new Map(pids.map((pid) => [pid, SAMPLED])), fail });
    const dirs = pids.map((pid, index) => {
      process.kill(pid, 0);
      return run(projectDir, `running-${index}`, running(root, {
        pid, order_id: ORDER, process_started_at: OLD,
      }));
    });
    addFinishedRuns(projectDir);

    const result = await projects([PROJECT, '--order', ORDER, '--json'], { runsRootPath: root, homeRoot: HOME_ROOT });

    assert.deepEqual(calls.map(({ kind }) => kind), ['listing'], calls.map(({ stack }) => stack).join('\n'));
    assert.equal(result.exitCode, 0, result.output);
    const rows = new Map(JSON.parse(result.output).map((row) => [row.run, row.verdict]));
    assert.equal(rows.size, 4);
    for (const dir of dirs) {
      assert.equal(rows.get(path.basename(dir)), fail ? 'running' : 'abandoned', result.output);
      assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8')).state, 'running');
      assert.equal(fs.existsSync(path.join(dir, 'meta.json')), false);
    }
    assert.equal(rows.get('finished-0'), 'PASS');
    assert.equal(rows.get('finished-1'), 'PASS');
  });
}
