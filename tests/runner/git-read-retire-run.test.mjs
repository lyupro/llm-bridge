import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { unlock } from '../../cli/unlock.mjs';
import { AGENTS } from '../../src/home/lib/agents.mjs';
import { BRAND_HOME } from '../../src/home/lib/brand-home.mjs';
import { directoryDigest } from '../../src/home/lib/kernel-lock.mjs';
import { gitReadRegistryDir, resolveBinding, tokenKey } from '../../src/home/lib/runner/git-binding.mjs';
import { publishGitReadBinding } from '../../src/home/lib/runner/git-read-publish.mjs';
import { retireRunGitRead } from '../../src/home/lib/runner/git-read-retire-run.mjs';
import { startGitRead } from '../../src/home/lib/runner/worker-git-read.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const now = () => new Date('2026-12-06T20:00:00.000Z');

function fixture() {
  const homeRoot = makeTempTree('git-read-retire-run-');
  const stateDir = path.join(homeRoot, 'state');
  const runDir = path.join(homeRoot, 'run');
  fs.mkdirSync(runDir);
  return { homeRoot, stateDir, runDir, now };
}

function writeOrder(runDir, order) {
  fs.writeFileSync(path.join(runDir, 'worker.json'), JSON.stringify(order), 'utf8');
}

async function activateRun({ runDir, homeRoot, stateDir }) {
  const agent = Object.keys(AGENTS).find((name) => !AGENTS[name].writes);
  const { launchId, digest, recordFile, expiresAt } = publishGitReadBinding({
    runDir, homeRoot, agent, phase: null, repoRoot: homeRoot, budgetMinutes: 5, now: now(),
    grant: { paths: { kind: 'whole' }, operations: ['status'], target: { kind: 'uncommitted' }, history: null },
  });
  const order = {
    agent, repo: homeRoot,
    git_read: { launch_id: launchId, digest, record_file: recordFile, expires_at: expiresAt },
  };
  writeOrder(runDir, order);
  const { token } = await startGitRead({ runDir, order, stateDir, now });
  return {
    stateDir, token, expectedHomeId: directoryDigest(homeRoot), now: now(),
    liveness: () => ({ state: 'running' }),
  };
}

test('D32/D33 retire a run key even if its registration survives and tolerate repeated retirement', async (t) => {
  const f = fixture();
  const lookup = await activateRun(f);
  assert.equal(resolveBinding(lookup).ok, true);

  const registration = path.join(gitReadRegistryDir(f.stateDir), `${tokenKey(lookup.token)}.json`);
  const unlink = fs.unlinkSync;
  const keepRegistration = t.mock.method(fs, 'unlinkSync', (file) => {
    if (file !== registration) unlink(file);
  });
  try {
    assert.deepEqual(await retireRunGitRead(f.runDir, f), { retired: true });
    assert.equal(resolveBinding(lookup).reason, 'retired-binding');
  } finally {
    keepRegistration.mock.restore();
  }
  assert.deepEqual(await retireRunGitRead(f.runDir, f), { retired: true });
  assert.equal(fs.existsSync(registration), false);
  assert.equal(resolveBinding(lookup).ok, false);
});

test('D32: unlock awaits retirement for both abandoned and finished records', async (t) => {
  const f = fixture();
  const previousStateDir = BRAND_HOME.stateDir;
  BRAND_HOME.stateDir = f.stateDir;
  t.after(() => { BRAND_HOME.stateDir = previousStateDir; });
  const finishedDir = path.join(f.homeRoot, 'run-with-verdict');
  fs.mkdirSync(finishedDir);
  for (const dir of [f.runDir, finishedDir]) {
    const status = { state: 'running', pid: 999999999, agent: 'codex-build' };
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(status), 'utf8');
  }
  const meta = { status: 'OK', finished_at: now().toISOString() };
  fs.writeFileSync(path.join(finishedDir, 'meta.json'), JSON.stringify(meta), 'utf8');
  const lookups = [await activateRun(f), await activateRun({ ...f, runDir: finishedDir })];
  assert.equal(resolveBinding(lookups[0]).ok, true);
  assert.equal(resolveBinding(lookups[1]).reason, 'stale-binding');

  const result = await unlock([path.basename(f.homeRoot)], { runsRootPath: path.dirname(f.homeRoot) });

  assert.equal(result.exitCode, 0);
  assert.match(result.output, /Closed 2 running records/);
  assert.match(result.output, /\babandoned\b/);
  assert.match(result.output, /\bfinished\b/);
  for (const lookup of lookups) assert.equal(resolveBinding(lookup).reason, 'unknown-binding');
});

for (const [label, order] of [['absent', {}], ['null', { git_read: null }]]) {
  test(`a run with git_read ${label} needs no retirement`, async () => {
    const f = fixture();
    writeOrder(f.runDir, order);
    assert.deepEqual(await retireRunGitRead(f.runDir, f), { retired: false });
    assert.equal(fs.existsSync(f.stateDir), false);
  });
}

test('a missing or unreadable worker order needs no retirement', async () => {
  const f = fixture();
  assert.deepEqual(await retireRunGitRead(f.runDir, f), { retired: false });
  fs.writeFileSync(path.join(f.runDir, 'worker.json'), 'invalid JSON', 'utf8');
  assert.deepEqual(await retireRunGitRead(f.runDir, f), { retired: false });
  assert.equal(fs.existsSync(f.stateDir), false);
});

test('an unusable launch registry returns the retirement error', async () => {
  const f = fixture();
  writeOrder(f.runDir, { git_read: { launch_id: 'retirement-failure-fixture' } });
  fs.writeFileSync(f.stateDir, '', 'utf8');

  const result = await retireRunGitRead(f.runDir, f);
  assert.equal(result.retired, false);
  assert.match(result.error, /\S/);
});
