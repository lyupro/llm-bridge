/** Verifies D35 retirement markers are written before crash reporting with a live worker. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readJsonFileSync } from '../../src/home/lib/json-file.mjs';
import { gitReadRegistryDir, launchIdHash } from '../../src/home/lib/runner/git-binding.mjs';
import {
  armGitReadLaunch, disarmGitReadLaunch, markArmedGitReadLaunches,
} from '../../src/home/lib/runner/git-read-crash-target.mjs';
import { collect, exitCodeFor } from '../../src/home/lib/write-meta.mjs';
import { buildResult, COMPLETED_COMMAND, makeRun } from '../meta/test-fixtures.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const runnerUrl = new URL('../../src/home/lib/run-codex.mjs', import.meta.url).href;
const contextUrl = new URL('../../src/home/lib/runner/run-context.mjs', import.meta.url).href;
const crashTargetUrl = new URL('../../src/home/lib/runner/git-read-crash-target.mjs', import.meta.url).href;
const agent = 'codex-build';
const launchId = 'crashing launch';
const now = new Date('2026-12-06T20:00:00.000Z');
const writeFailure = 'fixture marker publication denied';

function markerFile(stateDir, id) {
  return path.join(gitReadRegistryDir(stateDir), `retire-${launchIdHash(id)}.json`);
}

function arm(t, stateDir, launchId) {
  armGitReadLaunch({ stateDir, launchId });
  t.after(() => disarmGitReadLaunch(launchId));
}

test('marks every armed launch across state directories and leaves a disarmed launch untouched', (t) => {
  const root = makeTempTree('git-read-crash-target-');
  const parentState = path.join(root, 'parent', 'state');
  const childState = path.join(root, 'child', 'state');
  fs.mkdirSync(path.dirname(parentState));
  fs.mkdirSync(path.dirname(childState));
  arm(t, parentState, 'parent');
  arm(t, childState, 'child');
  arm(t, childState, 'disarmed');
  disarmGitReadLaunch('disarmed');

  assert.deepEqual(markArmedGitReadLaunches(now), []);
  for (const [stateDir, launchId] of [[parentState, 'parent'], [childState, 'child']]) {
    assert.deepEqual(readJsonFileSync(markerFile(stateDir, launchId)), { launchId, markedAt: now.toISOString() });
  }
  assert.equal(fs.existsSync(markerFile(childState, 'disarmed')), false);
});

test('returns a marker-write failure and still marks the next launch', (t) => {
  const stateDir = path.join(makeTempTree('git-read-crash-target-failure-'), 'state');
  const failed = markerFile(stateDir, 'fails');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === failed) throw Object.assign(new Error(writeFailure), { code: 'EIO' });
    return rename(source, target);
  });
  arm(t, stateDir, 'fails');
  arm(t, stateDir, 'still marked');

  assert.deepEqual(markArmedGitReadLaunches(now), [{ launchId: 'fails', message: writeFailure }]);
  assert.equal(fs.existsSync(failed), false);
  assert.deepEqual(readJsonFileSync(markerFile(stateDir, 'still marked')), {
    launchId: 'still marked', markedAt: now.toISOString(),
  });
});

async function crash({ dir, stateDir, worker, failMarker }) {
  const log = path.join(dir, 'stderr.log');
  const marker = markerFile(stateDir, launchId);
  const script = `
    import fs from 'node:fs';
    import { installRunnerCrashBoundary } from ${JSON.stringify(runnerUrl)};
    import { setRun, setWorkerDir } from ${JSON.stringify(contextUrl)};
    import { armGitReadLaunch } from ${JSON.stringify(crashTargetUrl)};
    const marker = ${JSON.stringify(marker)};
    const append = fs.appendFileSync;
    fs.appendFileSync = (file, ...args) => {
      if (file === ${JSON.stringify(log)}) {
        fs.writeSync(1, fs.existsSync(marker) ? 'marker present at crash log\\n' : 'marker absent at crash log\\n');
      }
      return append(file, ...args);
    };
    ${failMarker ? `
      const rename = fs.renameSync;
      fs.renameSync = (source, target) => {
        if (target === marker) throw Object.assign(new Error(${JSON.stringify(writeFailure)}), { code: 'EIO' });
        return rename(source, target);
      };
    ` : ''}
    installRunnerCrashBoundary();
    setWorkerDir(${JSON.stringify(worker ? dir : null)});
    setRun(${JSON.stringify(dir)}, ${JSON.stringify(agent)});
    ${worker ? `armGitReadLaunch(${JSON.stringify({ stateDir, launchId })});` : ''}
    throw new Error('fixture crash');
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 10_000, killSignal: 'SIGKILL',
  });
  const stdout = [];
  const stderr = [];
  const closed = once(child, 'close');
  try {
    child.stdout.setEncoding('utf8').on('data', (chunk) => stdout.push(chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => stderr.push(chunk));
    const [code, signal] = await closed;
    assert.equal(signal, null, stderr.join(''));
    return { code, stdout: stdout.join(''), stderr: stderr.join('') };
  } finally {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

for (const failMarker of [false, true]) {
  test(`worker crash preserves the verdict ${failMarker ? 'when marking fails' : 'after marking first'}`, async () => {
    const stateDir = path.join(makeTempTree('git-read-crash-state-'), 'state');
    const dir = makeRun({
      result: buildResult([]),
      events: [{ type: 'thread.started', thread_id: 'marker-fixture' }, COMPLETED_COMMAND],
      status: { state: 'running', agent, stop: { trigger: 'exit' } },
    });
    const { meta } = await collect(dir, agent, 0);
    assert.equal(meta.status, 'OK');
    const metaFile = path.join(dir, 'meta.json');
    const recorded = fs.readFileSync(metaFile);

    const child = await crash({ dir, stateDir, worker: true, failMarker });

    assert.equal(child.code, exitCodeFor(meta.status), child.stderr);
    assert.deepEqual(fs.readFileSync(metaFile), recorded);
    assert.match(fs.readFileSync(path.join(dir, 'reply.txt'), 'utf8'), /^OK\b/);
    const log = fs.readFileSync(path.join(dir, 'stderr.log'), 'utf8');
    assert.match(log, /run-codex crash: Error: fixture crash/);
    if (failMarker) {
      assert.equal(fs.existsSync(markerFile(stateDir, launchId)), false);
      assert.deepEqual(log.split(/\r?\n/).filter((line) => line.startsWith('Git-read retirement marker failed:')), [
        `Git-read retirement marker failed: ${launchId}: ${writeFailure}`,
      ]);
    } else {
      assert.equal(child.stdout, 'marker present at crash log\n');
      assert.equal(readJsonFileSync(markerFile(stateDir, launchId)).launchId, launchId);
      assert.doesNotMatch(log, /Git-read retirement marker failed:/);
    }
  });
}

test('launcher crash keeps the FAIL verdict and writes no retirement marker', async () => {
  const root = makeTempTree('git-read-crash-launcher-');
  const stateDir = path.join(root, 'state');
  const dir = path.join(root, 'run');
  fs.mkdirSync(dir);

  const child = await crash({ dir, stateDir, worker: false, failMarker: false });

  assert.equal(child.code, exitCodeFor('FAIL'), child.stderr);
  assert.match(child.stdout, /FAIL — Codex runner crashed: fixture crash/);
  assert.equal(readJsonFileSync(path.join(dir, 'meta.json')).status, 'FAIL');
  assert.equal(fs.existsSync(gitReadRegistryDir(stateDir)), false);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'stderr.log'), 'utf8'), /Git-read retirement marker failed:/);
});
