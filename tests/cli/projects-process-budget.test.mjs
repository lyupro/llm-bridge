/** Counts OW-147 identity launches at the subprocess boundary of the project and prune commands. */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { projects } from '../../cli/projects.mjs';
import { prune } from '../../cli/prune.mjs';
import { HEARTBEAT_FILE, HEARTBEAT_STALE_MS } from '../../src/home/lib/heartbeat.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const PROJECT = 'sample';
const ORDER = 'OW-147';
const HOME_ROOT = fileURLToPath(new URL('../../src/home/', import.meta.url));

function addFinishedRuns(projectDir) {
  for (const [index, pid] of [process.pid, process.ppid].entries()) {
    process.kill(pid, 0);
    const dir = path.join(projectDir, `finished-${index}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({
      state: 'finished',
      pid,
      order_id: ORDER,
      process_started_at: '2001-01-01T00:00:00.000Z',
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

test('projects launches no subprocesses for finished runs while prune planning still probes', async (t) => {
  const root = makeTempTree('projects-process-budget-');
  const projectDir = path.join(root, PROJECT);
  fs.mkdirSync(projectDir);
  const options = { runsRootPath: root, homeRoot: HOME_ROOT };

  const spawn = t.mock.method(childProcess, 'spawnSync');
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });

  const counts = [];
  const commands = [['--json'], [PROJECT, '--json'], [PROJECT, '--order', ORDER, '--json'], []];
  for (const finished of [0, 2]) {
    if (finished > 0) addFinishedRuns(projectDir);
    for (const args of commands) {
      spawn.mock.resetCalls();
      const result = await projects(args, options);
      assert.equal(result.exitCode, 0, result.output);
      if (args[0] === '--json') {
        assert.equal(JSON.parse(result.output)[0].runs, finished);
      } else if (args.includes('--json')) {
        assert.equal(JSON.parse(result.output).length, finished);
      } else {
        assert.match(result.output, /sample/);
      }
      counts.push(spawn.mock.callCount());
    }
  }

  spawn.mock.resetCalls();
  const result = await prune([PROJECT, 'finished-0', '--purge', '--json'], options);
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(JSON.parse(result.output).status, 'plan');
  const pruneLaunches = spawn.mock.callCount();
  t.diagnostic(`Project launch counts with 0 and 2 finished runs: ${counts.join(', ')}. Prune plan: ${pruneLaunches}.`);
  assert.ok(pruneLaunches > 0, 'prune must reach the subprocess boundary with the same runs');
  assert.deepEqual(counts, [0, 0, 0, 0, 0, 0, 0, 0]);
});
