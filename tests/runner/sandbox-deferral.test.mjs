/** OW-134: an unfinished Windows setup check refuses before registration can spend quota. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { launchRows } from '../../src/home/lib/meta/launch-rows.mjs';
import { SANDBOX_SETUP_COOLDOWN_MS } from '../../src/home/lib/runner/sandbox-setup-record.mjs';
import {
  ALIVE, FINALIZATION_WARNING, READY, WINDOWS, assertAction, assertRefused, assertStarted, fixture, folders,
  launch, launchWithIpc, readJson, takeCalls,
} from './sandbox-setup-launch-fixture.mjs';

test('an unfinished check refuses for free, then allows a fresh check after the pause', WINDOWS, (t) => {
  const tree = fixture(t);
  assertRefused(launch(tree, { scenario: 'timeout' }), 'sandbox-setup-deferred', /This sandbox check did not finish cleanly/);
  assert.deepEqual(takeCalls(tree), [...READY, 'sandbox']);
  assert.deepEqual(folders(tree), []);
  const cooldown = readJson(tree.record);
  assert.equal(cooldown.state, 'cooldown');
  assert.equal(cooldown.cooldownReason, 'interrupted');
  assert.equal(Date.parse(cooldown.retryAt) - Date.parse(cooldown.at), SANDBOX_SETUP_COOLDOWN_MS);

  const retry = launch(tree);
  assertRefused(retry, 'sandbox-setup-deferred', /An earlier sandbox check did not finish cleanly/);
  assert.ok(retry.stderr.includes(cooldown.retryAt));
  assert.deepEqual(takeCalls(tree), READY);
  assert.deepEqual(folders(tree), []);
  assert.deepEqual(readJson(tree.record), cooldown);

  const past = Date.now() - 1000;
  fs.writeFileSync(tree.record, JSON.stringify({
    ...cooldown, at: new Date(past - SANDBOX_SETUP_COOLDOWN_MS).toISOString(), retryAt: new Date(past).toISOString(),
  }), 'utf8');
  assertStarted(tree, launch(tree));
  assert.deepEqual(takeCalls(tree), [...READY, ...ALIVE]);
  assert.equal(readJson(tree.record).state, 'ready');
});

for (const scenario of ['dead', 'busy', 'broken-marking']) {
  test(`a ${scenario} refusal leaves the next check eligible`, WINDOWS, (t) => {
    const tree = fixture(t);
    if (scenario === 'busy') {
      const active = path.join(tree.project, 'other-live-run');
      fs.mkdirSync(active);
      fs.writeFileSync(path.join(active, 'status.json'), JSON.stringify({
        state: 'running', pid: process.pid, agent: 'codex-build', repo: tree.repo,
        order_id: 'busy-order', slug: 'busy-order', started_at: new Date().toISOString(),
      }), 'utf8');
    }
    const output = launch(tree, { scenario });
    if (scenario === 'dead') {
      assertRefused(output, 'sandbox-dead', /The Codex sandbox on this host cannot start a process/, 2);
      assert.deepEqual(takeCalls(tree), [...READY, 'sandbox', 'sandbox', '--version']);
    } else {
      if (scenario === 'busy') {
        assertRefused(output, 'run-in-progress', /already active for this repository/);
      } else {
        assert.equal(output.status, 1, output.stderr || output.stdout || output.error?.message);
        assert.equal(output.stderr, '');
        assert.match(output.stdout, /^FAIL — .*settlementMarking.*must be true or false[^\r\n]*\r?\nThe run folder was not created; quota was not spent\./);
        assertAction(output.stdout, 'runner-fault');
        assert.equal(output.stdout.trimEnd().split(/\r?\n/).length, 3);
        fs.writeFileSync(tree.config, '{}\n', 'utf8');
      }
      assert.deepEqual(takeCalls(tree), [...READY, ...ALIVE]);
    }
    assert.deepEqual(folders(tree), scenario === 'busy' ? ['other-live-run'] : []);
    assert.equal(readJson(tree.record).state, 'ready');
    assert.equal(readJson(tree.record).positives, null);
    const next = { ...tree, ...tree.repository('next-order') };
    assertStarted(next, launch(next));
    assert.deepEqual(takeCalls(tree), [...READY, ...ALIVE]);
  });
}

for (const mode of ['unreadable', 'unwritable']) {
  test(`an ${mode} setup record refuses before starting a sandbox`, WINDOWS, (t) => {
    const tree = fixture(t);
    if (mode === 'unreadable') {
      fs.mkdirSync(tree.record, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(tree.recordRoot), { recursive: true });
      fs.writeFileSync(tree.recordRoot, 'This file blocks creation of the record directory.\n', 'utf8');
    }
    assertRefused(launch(tree), 'sandbox-setup-record', /The shared sandbox setup record could not be read or written/);
    assert.deepEqual(takeCalls(tree), READY);
    assert.deepEqual(folders(tree), []);
  });
}

test('a setup finalization warning leaves an admitted launch successful and reaches the reply', WINDOWS, (t) => {
  const tree = fixture(t);
  const output = launch(tree, { scenario: 'finalize-failed' });
  const { runDir, status } = assertStarted(tree, output);
  assert.doesNotMatch(output.stdout, /shared sandbox setup record|^Action: /m);
  assert.equal(status.sandbox_setup_warning, FINALIZATION_WARNING);
  assert.deepEqual(launchRows(runDir), [FINALIZATION_WARNING]);
  assert.equal(readJson(tree.record).state, 'pending');
  assert.deepEqual(takeCalls(tree), [...READY, ...ALIVE]);
});

test('different repositories wait for the same account setup lock through registration', WINDOWS, async (t) => {
  const tree = fixture(t);
  const second = { ...tree, ...tree.repository('second-order') };
  const firstLaunch = launchWithIpc(tree, { holdRegistration: true });
  let secondLaunch;
  const stop = setTimeout(() => {
    firstLaunch.child.kill();
    secondLaunch?.child.kill();
  }, 20_000);
  try {
    assert.equal(await firstLaunch.message, 'registering');
    assert.equal(readJson(tree.record).state, 'pending');
    assert.deepEqual(takeCalls(tree), [...READY, ...ALIVE]);
    secondLaunch = launchWithIpc(second, { observeContention: true });
    assert.equal(await secondLaunch.message, 'setup-contended');
    assert.deepEqual(takeCalls(tree), READY);
    assert.deepEqual(folders(second), []);
    firstLaunch.child.send('proceed');
    const [firstResult, secondResult] = await Promise.all([firstLaunch.done, secondLaunch.done]);
    assertStarted(tree, firstResult);
    assertStarted(second, secondResult, 'record');
    assert.deepEqual(takeCalls(tree), []);
  } finally {
    clearTimeout(stop);
    for (const run of [firstLaunch, secondLaunch].filter(Boolean)) {
      if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill();
      await run.done;
    }
  }
});
