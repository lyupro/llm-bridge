import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { kernelLockStrategy } from '../../src/home/lib/kernel-lock.mjs';
import { SANDBOX_SETUP_COOLDOWN_MS } from '../../src/home/lib/runner/sandbox-setup-record.mjs';
import { runSandboxSetupTransaction } from '../../src/home/lib/runner/sandbox-setup-transaction.mjs';
import { startStartupDeadline } from '../../src/home/lib/runner/startup-timing.mjs';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const supported = { skip: kernelLockStrategy() === null && 'kernel lock unavailable' };
const START = Date.UTC(2026, 11, 16, 12);
const MODE = 'a'.repeat(64);
const completed = { attempts: [{ completion: 'closed' }], witness: { completion: null } };
const unexpected = () => assert.fail('unexpected callback');

function fixture() {
  const tree = makeTempTree('setup-recovery-');
  const setupKey = createHash('sha256').update(tree).digest('hex');
  const root = path.join(tree, 'record');
  const file = path.join(root, `${setupKey}.json`);
  let time = START;
  const options = {
    setupKey, modeKey: MODE, codexHome: path.join(tree, 'codex'), root, waitMs: 0, pauseMs: () => 25,
    deadline: startStartupDeadline({ clock: () => 0 }),
  };
  const run = (callbacks, overrides) => runSandboxSetupTransaction({ ...options, now: () => time, ...overrides }, {
    check: () => completed, admit: () => ({ value: 'admitted' }), ...callbacks,
  });
  const record = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  return { tree, file, options, run, record, advance(ms) { time += ms; } };
}

function assertContended(result) {
  assert.ok(Number.isInteger(result.waitedMs) && result.waitedMs >= 0);
  assert.deepEqual(result, { state: 'contended', waitedMs: result.waitedMs });
}

test('a thrown check writes cooldown from detection and rethrows the original error', supported, async () => {
  const { run, record, advance } = fixture();
  const failure = new Error('check failed');
  await assert.rejects(run({ check() { advance(3000); throw failure; }, admit: unexpected }), (error) => error === failure);
  const retryAt = new Date(START + 3000 + SANDBOX_SETUP_COOLDOWN_MS).toISOString();
  assert.equal(record().state, 'cooldown');
  assert.equal(record().retryAt, retryAt);
  assert.equal(record().cooldownReason, 'check-threw');
  assert.deepEqual(await run({ check: unexpected, admit: unexpected }), { state: 'deferred', retryAt });
});

for (const failingCallback of ['check', 'admit']) {
  test(`a failed recovery write preserves the original ${failingCallback} error and pending record`, supported, async (t) => {
    const { run, record, file } = fixture();
    const rename = fs.renameSync;
    const failure = new Error('original failure');
    let replacements = 0;
    t.mock.method(fs, 'renameSync', (...args) => {
      if (args[1] === file && ++replacements === 2) throw new Error('recovery failed');
      return rename(...args);
    });
    await assert.rejects(run({ [failingCallback]() { throw failure; } }), (error) => error === failure);
    assert.equal(record().state, 'pending');
    assert.equal((await run({ check: unexpected, admit: unexpected })).reason, 'abandoned-pending');
    assert.equal(record().state, 'cooldown');
  });
}

test('a failed anchor write returns storage-failed and leaves the abandoned record intact', supported, async (t) => {
  const { run, file, record } = fixture();
  const rename = fs.renameSync;
  const failure = new Error('write refused');
  let replacements = 0;
  t.mock.method(fs, 'renameSync', (...args) => {
    if (args[1] === file && ++replacements > 1) throw failure;
    return rename(...args);
  });
  assert.equal((await run()).publication.state, 'failed');
  const original = record();
  assert.equal(original.state, 'pending');
  assert.deepEqual(await run({ check: unexpected, admit: unexpected }), { state: 'storage-failed', error: failure });
  assert.deepEqual(record(), original);
});

test('the setup lock serializes check and admission across modes while another setup proceeds', supported, async () => {
  const { run, record, options } = fixture();
  const otherSetupKey = createHash('sha256').update(`other-${options.setupKey}`).digest('hex');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const sequence = [];
  const first = run({
    check() { sequence.push('first check'); return completed; },
    async admit() {
      sequence.push('first admit');
      entered.resolve();
      await release.promise;
      sequence.push('first admitted');
      return { value: 'first' };
    },
  });
  await Promise.race([entered.promise, first]);
  assert.equal(record().state, 'pending');
  const second = run({
    check() { sequence.push('second check'); return completed; },
    admit() { sequence.push('second admit'); return { value: 'second' }; },
  }, { modeKey: 'b'.repeat(64), waitMs: 2000 });
  try {
    assertContended(await run({ check: unexpected, admit: unexpected }));
    const other = await run({}, { setupKey: otherSetupKey });
    assert.equal(other.state, 'checked');
    assert.equal(other.value, 'admitted');
    assert.deepEqual(sequence, ['first check', 'first admit']);
  } finally {
    release.resolve();
    await Promise.all([first, second]);
  }
  assert.equal((await first).value, 'first');
  assert.equal((await second).value, 'second');
  assert.deepEqual(sequence, ['first check', 'first admit', 'first admitted', 'second check', 'second admit']);
  assert.equal(record().state, 'ready');
});

test('one setup key contends only within the same resolved record root', supported, async () => {
  const { tree, options, run, record } = fixture();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = run({
    async check() {
      entered.resolve();
      await release.promise;
      return completed;
    },
  });
  try {
    await Promise.race([entered.promise, first]);
    const sameRoot = process.platform === 'win32' ? options.root.toUpperCase() : options.root;
    const alias = `${sameRoot}${path.sep}.`;
    assertContended(await run({ check: unexpected, admit: unexpected }, { root: alias }));
    const otherRoot = path.join(tree, 'other-record');
    const second = await run({}, { root: otherRoot });
    assert.equal(second.state, 'checked');
    const other = JSON.parse(fs.readFileSync(path.join(otherRoot, `${options.setupKey}.json`), 'utf8'));
    assert.equal(other.state, 'ready');
    assert.equal(record().state, 'pending');
  } finally {
    release.resolve();
    await first;
  }
  assert.equal(record().state, 'ready');
});

function startPendingChild(tree, options) {
  const script = path.join(tree, 'hold-pending.mjs');
  const url = new URL('../../src/home/lib/runner/sandbox-setup-transaction.mjs', import.meta.url).href;
  fs.writeFileSync(script, `
    import { runSandboxSetupTransaction } from ${JSON.stringify(url)};
    import { startStartupDeadline } from ${JSON.stringify(new URL('../../src/home/lib/runner/startup-timing.mjs', import.meta.url).href)};
    await runSandboxSetupTransaction({
      ...${JSON.stringify(options)}, pauseMs: () => 25, deadline: startStartupDeadline(),
    }, {
      check() {
        process.stdout.write('pending\\n');
        process.stdin.resume();
        return new Promise(() => {});
      },
      admit() { throw new Error('the held check never completes'); },
    });
  `, 'utf8');
  return spawn(process.execPath, isolatedNodeArgs(makeAccountProfile(), [script]), { windowsHide: true });
}

async function killChild(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

test('a killed holder leaves pending and the next entrant anchors one cooldown', { ...supported, timeout: 8000 }, async (t) => {
  const { tree, file, run, record, advance, options } = fixture();
  const child = startPendingChild(tree, options);
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
  try {
    const [data] = await Promise.race([
      once(child.stdout, 'data', { signal: t.signal }),
      once(child, 'close', { signal: t.signal }).then(([code]) => assert.fail(`child exited ${code}: ${stderr}`)),
    ]);
    assert.equal(data.toString('utf8').trim(), 'pending');
    assert.equal(record().state, 'pending');
  } finally {
    await killChild(child);
  }

  const rename = fs.renameSync;
  let replacements = 0;
  t.mock.method(fs, 'renameSync', (...args) => {
    if (args[1] === file) replacements += 1;
    return rename(...args);
  });
  const retryAt = new Date(START + SANDBOX_SETUP_COOLDOWN_MS).toISOString();
  assert.deepEqual(await run({ check: unexpected, admit: unexpected }), { state: 'deferred', retryAt, reason: 'abandoned-pending' });
  const anchored = record();
  assert.equal(anchored.state, 'cooldown');
  assert.equal(anchored.retryAt, retryAt);
  assert.equal(anchored.cooldownReason, 'abandoned-pending');
  assert.equal(replacements, 1);
  advance(1000);
  assert.deepEqual(await run({ check: unexpected, admit: unexpected }), { state: 'deferred', retryAt });
  assert.equal(replacements, 1);
  assert.deepEqual(record(), anchored);
  advance(SANDBOX_SETUP_COOLDOWN_MS);
  assert.equal((await run()).state, 'checked');
  assert.equal(replacements, 3);
  assert.equal(record().state, 'ready');
});

test('an unsupported kernel namespace never opens storage or resolves the account root', async (t) => {
  const { options } = fixture();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  t.mock.method(os, 'userInfo', unexpected);
  t.mock.method(fs, 'openSync', unexpected);
  const callbacks = { check: unexpected, admit: unexpected };
  await assert.rejects(runSandboxSetupTransaction({ ...options, setupKey: 'invalid' }, callbacks), {
    name: 'TypeError', message: 'Expected a sandbox setup key',
  });
  assert.deepEqual(await runSandboxSetupTransaction({ ...options, root: undefined }, {
    check: unexpected, admit: unexpected,
  }), { state: 'unsupported' });
});
