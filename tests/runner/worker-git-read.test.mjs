/** Plan_85 D32/D33: a pass verifies its published record and retires its key. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { AGENTS } from '../../src/home/lib/agents.mjs';
import { BRAND_HOME } from '../../src/home/lib/brand-home.mjs';
import { readJsonFileSync } from '../../src/home/lib/json-file.mjs';
import { directoryDigest } from '../../src/home/lib/kernel-lock.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { gitReadRegistryDir, launchIdHash, resolveBinding, tokenKey } from '../../src/home/lib/runner/git-binding.mjs';
import { disarmGitReadLaunch, markArmedGitReadLaunches } from '../../src/home/lib/runner/git-read-crash-target.mjs';
import { gitReadAttemptNotice } from '../../src/home/lib/runner/git-read-prompt.mjs';
import { publishGitReadBinding } from '../../src/home/lib/runner/git-read-publish.mjs';
import { launchRetirementMarked } from '../../src/home/lib/runner/git-read-retire-marker.mjs';
import { setWorkerDir } from '../../src/home/lib/runner/run-context.mjs';
import { worker } from '../../src/home/lib/runner/worker.mjs';
import { GIT_READ_KEY_DELIVERY, startGitRead } from '../../src/home/lib/runner/worker-git-read.mjs';
import { exitCodeFor } from '../../src/home/lib/write-meta.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const now = () => new Date('2026-12-06T20:00:00.000Z');
const agent = Object.keys(AGENTS).find((name) => !AGENTS[name].writes);

test('D40 keeps key delivery off', () => {
  assert.equal(GIT_READ_KEY_DELIVERY, false);
});

function fixture() {
  const homeRoot = makeTempTree('worker-git-read-');
  const stateDir = path.join(homeRoot, 'state');
  const runDir = path.join(homeRoot, 'run');
  fs.mkdirSync(runDir);
  const { launchId, digest, recordFile, expiresAt } = publishGitReadBinding({
    runDir, homeRoot, agent, phase: null, repoRoot: homeRoot, budgetMinutes: 5, now: now(),
    grant: { paths: { kind: 'whole' }, operations: ['status'], target: { kind: 'uncommitted' }, history: null },
  });
  const binding = { launch_id: launchId, digest, record_file: recordFile, expires_at: expiresAt };
  return {
    homeRoot, stateDir, runDir, now,
    order: { agent, repo: homeRoot, git_read: binding },
  };
}

for (const [label, order] of [['null', { git_read: null }], ['absent', {}]]) {
  test(`an order with git_read ${label} has no token and needs no retirement`, async () => {
    const binding = await startGitRead({ order });
    assert.equal(binding.token, null);
    assert.equal(binding.deliver, false);
    assert.equal(binding.note, undefined);
    await binding.finish();
  });
}

test('a live pass without delivery permission activates its key and finish terminally retires it', async (t) => {
  const f = fixture();
  const launchId = f.order.git_read.launch_id;
  t.after(() => disarmGitReadLaunch(launchId));
  const { token, deliver, note, finish } = await startGitRead(f);
  assert.equal(deliver, false);
  assert.equal(note, undefined);
  const lookup = {
    stateDir: f.stateDir, token, expectedHomeId: directoryDigest(f.homeRoot), now: now(),
    liveness: ({ runDir }) => {
      assert.equal(runDir, f.runDir);
      return { state: 'running' };
    },
  };
  const live = resolveBinding(lookup);
  assert.equal(live.ok, true);
  assert.equal(live.launchId, launchId);

  const registration = path.join(gitReadRegistryDir(f.stateDir), `${tokenKey(token)}.json`);
  const unlink = fs.unlinkSync;
  // D33: the tombstone must refuse a key even if its registration survives the cleanup.
  const keepRegistration = t.mock.method(fs, 'unlinkSync', (file) => {
    if (file !== registration) unlink(file);
  });
  try {
    await finish();
    assert.equal(resolveBinding(lookup).reason, 'retired-binding');
    assert.deepEqual(markArmedGitReadLaunches(now()), []);
    assert.equal(launchRetirementMarked({ stateDir: f.stateDir, launchId }), false);
  } finally {
    keepRegistration.mock.restore();
  }
  await finish();
  assert.equal(fs.existsSync(registration), false);
  assert.equal(resolveBinding(lookup).ok, false);
  await assert.rejects(startGitRead(f), { message: 'retired-binding' });
});

test('D39 accepts enabled delivery when the binding home ID matches', async (t) => {
  const f = fixture();
  f.order.git_read.delivery = { enabled: true, preflight_outcome: 'ok', preflight_home_id: directoryDigest(f.homeRoot) };
  const { token, deliver, note, finish } = await startGitRead(f);
  t.after(finish);
  assert.ok(token);
  assert.equal(deliver, true);
  assert.equal(note, undefined);
});

test('D39 rejects a mismatching preflight home ID before arming or activating the launch', async (t) => {
  const f = fixture();
  const launchId = f.order.git_read.launch_id;
  t.after(() => disarmGitReadLaunch(launchId));
  const homeId = directoryDigest(f.homeRoot);
  const preflightHomeId = 'different-preflight-home';
  f.order.git_read.delivery = { enabled: true, preflight_outcome: 'ok', preflight_home_id: preflightHomeId };
  await assert.rejects(startGitRead(f), ({ message }) => message.includes(preflightHomeId) && message.includes(homeId));
  assert.equal(fs.existsSync(gitReadRegistryDir(f.stateDir)), false);
  assert.deepEqual(markArmedGitReadLaunches(now()), []);
  assert.equal(launchRetirementMarked({ stateDir: f.stateDir, launchId }), false);
});

test('D35 arms the launch before activation publishes it', async (t) => {
  const f = fixture();
  const { stateDir } = f;
  const launchId = f.order.git_read.launch_id;
  t.after(() => disarmGitReadLaunch(launchId));
  const launchFile = path.join(gitReadRegistryDir(stateDir), `launch-${launchIdHash(launchId)}.json`);
  const rename = fs.renameSync;
  let markedBeforePublication;
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === launchFile) {
      markArmedGitReadLaunches(now());
      markedBeforePublication = launchRetirementMarked({ stateDir, launchId });
    }
    return rename(source, target);
  });

  await assert.rejects(startGitRead(f), { message: 'retired-binding' });
  assert.equal(markedBeforePublication, true);
});

test('D35 keeps the launch armed when retirement fails', async (t) => {
  const f = fixture();
  const { stateDir } = f;
  const launchId = f.order.git_read.launch_id;
  t.after(() => disarmGitReadLaunch(launchId));
  const { finish } = await startGitRead(f);
  const launchFile = path.join(gitReadRegistryDir(stateDir), `launch-${launchIdHash(launchId)}.json`);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === launchFile) throw Object.assign(new Error('retirement publication denied'), { code: 'EIO' });
    return rename(source, target);
  });

  await assert.rejects(finish(), { message: 'retirement publication denied' });
  assert.deepEqual(markArmedGitReadLaunches(now()), []);
  assert.equal(launchRetirementMarked({ stateDir, launchId }), true);
});

test('a changed byte in the published file prevents activation', async () => {
  const f = fixture();
  const recordFile = f.order.git_read.record_file;
  const bytes = fs.readFileSync(recordFile);
  bytes[bytes.length - 1] ^= 1;
  fs.writeFileSync(recordFile, bytes);
  await assert.rejects(startGitRead(f), { message: 'corrupt-binding' });
  assert.equal(fs.existsSync(f.stateDir), false);
});

test('a wrong digest prevents activation', async () => {
  const f = fixture();
  const binding = f.order.git_read;
  binding.digest = (binding.digest.startsWith('0') ? '1' : '0') + binding.digest.slice(1);
  await assert.rejects(startGitRead(f), { message: 'corrupt-binding' });
  assert.equal(fs.existsSync(f.stateDir), false);
});

test('an otherwise valid record outside the run directory prevents activation', async () => {
  const f = fixture();
  const otherRun = path.join(f.homeRoot, 'other-run');
  fs.mkdirSync(otherRun);
  await assert.rejects(startGitRead({ ...f, runDir: otherRun }), /directly inside runDir/);
  assert.equal(fs.existsSync(f.stateDir), false);
});

test('a launch id mismatch prevents activation', async () => {
  const f = fixture();
  f.order.git_read.launch_id += '-wrong';
  await assert.rejects(startGitRead(f), { message: 'launch id mismatch' });
  assert.equal(fs.existsSync(f.stateDir), false);
});

test('a registry error supplies the reason for an activation failure', async (t) => {
  const f = fixture();
  const launchId = f.order.git_read.launch_id;
  t.after(() => disarmGitReadLaunch(launchId));
  await assert.rejects(startGitRead({ ...f, stateDir: f.homeRoot }), /Invalid git binding field: stateDir/);
  assert.deepEqual(markArmedGitReadLaunches(now()).map((failure) => failure.launchId), [launchId]);
});

test('a pass with failed activation records a pre-start failure without calling Codex', async () => {
  const f = fixture();
  f.order.git_read.launch_id += '-wrong';
  fs.writeFileSync(path.join(f.runDir, 'worker.json'), JSON.stringify(f.order), 'utf8');
  fs.writeFileSync(path.join(f.runDir, 'task.md'), 'Frozen task\n', 'utf8');
  setWorkerDir(f.runDir);
  let exit;
  await worker(f.runDir, {
    admitWorker: async () => ({ admitted: true }),
    runCodex: () => assert.fail('Codex must not start when activation fails'),
    collect: () => assert.fail('There is no Codex result to collect'),
    commitRunRecord: () => {},
    exit: (code) => { exit = code; },
  });

  const reason = orderDiagnosticMessage('git-read-binding-activation', { message: 'launch id mismatch' });
  const meta = readJsonFileSync(path.join(f.runDir, 'meta.json'));
  assert.equal(meta.status, 'FAIL');
  assert.equal(meta.reason, reason);
  assert.equal(readJsonFileSync(path.join(f.runDir, 'status.json')).state, 'aborted_pre_start');
  const reply = fs.readFileSync(path.join(f.runDir, 'reply.txt'), 'utf8').trimEnd().split('\n');
  assert.equal(reply[0], `FAIL — ${reason}`);
  assert.ok(reply.includes(orderDiagnosticMessage('next-action', { variant: 'runner-fault' })));
  assert.ok(reply.includes(orderDiagnosticMessage('codex-not-started')));
  assert.equal(exit, exitCodeFor('FAIL'));
});

test('every read-only role gets the no-key notice on resume, and build gets no notice', async () => {
  for (const [agentName, { role, writes }] of Object.entries(AGENTS)) {
    const runDir = makeTempTree('worker-git-read-resume-');
    const task = 'Resume the frozen task\n';
    const args = ['exec', 'resume', 'fixture-thread'];
    fs.writeFileSync(path.join(runDir, 'worker.json'), JSON.stringify({ agent: agentName, repo: runDir, args }), 'utf8');
    fs.writeFileSync(path.join(runDir, 'task.md'), task, 'utf8');
    setWorkerDir(runDir);
    const stop = new Error('Fixture stops after capturing the prompt');
    await assert.rejects(worker(runDir, {
      admitWorker: async () => ({ admitted: true }),
      async runCodex(passedArgs, prompt, _eventsPath, _budget, { secrets }) {
        assert.deepEqual(passedArgs, args);
        assert.deepEqual(secrets, []);
        assert.equal(prompt, task + (writes ? '' : gitReadAttemptNotice(role, null)), agentName);
        throw stop;
      },
    }), (error) => error === stop);
  }
});

test('a pass logs malformed delivery before Codex, scrubs the withheld key and retires it when Codex throws', async (t) => {
  const f = fixture();
  const previousStateDir = BRAND_HOME.stateDir;
  BRAND_HOME.stateDir = f.stateDir;
  t.after(() => { BRAND_HOME.stateDir = previousStateDir; });
  const task = 'Frozen task\n';
  const args = ['exec'];
  const order = { ...f.order, args, budget_minutes: 5 };
  order.git_read.delivery = { enabled: 'true', preflight_outcome: 'ok', preflight_home_id: directoryDigest(f.homeRoot) };
  fs.writeFileSync(path.join(f.runDir, 'worker.json'), JSON.stringify(order), 'utf8');
  fs.writeFileSync(path.join(f.runDir, 'task.md'), task, 'utf8');
  const stderrLog = path.join(f.runDir, 'stderr.log');
  fs.writeFileSync(stderrLog, 'Existing runner line\n', 'utf8');
  setWorkerDir(f.runDir);

  const registry = gitReadRegistryDir(f.stateDir);
  const failure = new Error('Codex runner threw');
  let liveFiles;
  await assert.rejects(worker(f.runDir, {
    admitWorker: async () => ({ admitted: true }),
    async runCodex(passedArgs, passedTask, eventsPath, budget, options) {
      assert.deepEqual(passedArgs, args);
      assert.equal(passedTask, task + gitReadAttemptNotice(AGENTS[agent].role, null));
      assert.match(fs.readFileSync(stderrLog, 'utf8'), /^Existing runner line\n[^\r\n]*git_read\.delivery\.enabled[^\r\n]*\n$/);
      assert.equal(eventsPath, path.join(f.runDir, 'events.jsonl'));
      assert.equal(budget, order.budget_minutes);
      assert.deepEqual(Object.keys(options).sort(), ['cwd', 'secrets', 'watchdog']);
      assert.equal(options.cwd, order.repo);
      assert.equal(options.secrets.length, 1);
      assert.ok(!passedTask.includes(options.secrets[0]));
      liveFiles = fs.readdirSync(registry);
      assert.equal(liveFiles.length, 2);
      assert.ok(liveFiles.includes(`${tokenKey(options.secrets[0])}.json`));
      throw failure;
    },
  }), (error) => error === failure);
  assert.equal(fs.readFileSync(path.join(f.runDir, 'task.md'), 'utf8'), task);
  const retiredFiles = fs.readdirSync(registry);
  assert.equal(retiredFiles.length, 1);
  assert.ok(liveFiles.includes(retiredFiles[0]));
  const launch = readJsonFileSync(path.join(registry, retiredFiles[0]));
  assert.equal(launch.launchId, f.order.git_read.launch_id);
  assert.ok(launch.retiredAt);
});

test('a pass uses enabled order permission to deliver the same key it supplies for scrubbing', async (t) => {
  const f = fixture();
  const previousStateDir = BRAND_HOME.stateDir;
  BRAND_HOME.stateDir = f.stateDir;
  t.after(() => { BRAND_HOME.stateDir = previousStateDir; });
  const task = 'Frozen task\n';
  const order = { ...f.order, args: ['exec'], budget_minutes: 5 };
  order.git_read.delivery = { enabled: true, preflight_outcome: 'ok', preflight_home_id: directoryDigest(f.homeRoot) };
  fs.writeFileSync(path.join(f.runDir, 'worker.json'), JSON.stringify(order), 'utf8');
  fs.writeFileSync(path.join(f.runDir, 'task.md'), task, 'utf8');
  setWorkerDir(f.runDir);

  const failure = new Error('Codex runner threw');
  await assert.rejects(worker(f.runDir, {
    admitWorker: async () => ({ admitted: true }),
    async runCodex(_args, prompt, _eventsPath, _budget, { secrets }) {
      assert.equal(secrets.length, 1);
      assert.equal(prompt, task + gitReadAttemptNotice(AGENTS[agent].role, secrets[0]));
      assert.equal(fs.existsSync(path.join(f.runDir, 'stderr.log')), false);
      throw failure;
    },
  }), (error) => error === failure);
});
