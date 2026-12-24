import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { kernelLockStrategy } from '../../src/home/lib/kernel-lock.mjs';
import {
  SANDBOX_SETUP_COOLDOWN_MS, SANDBOX_SETUP_MAX_BYTES,
} from '../../src/home/lib/runner/sandbox-setup-record.mjs';
import {
  refreshSandboxSetup, refreshSandboxSetupTransaction, runSandboxSetupTransaction,
} from '../../src/home/lib/runner/sandbox-setup-transaction.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { startStartupDeadline } from '../../src/home/lib/runner/startup-timing.mjs';

const supported = { skip: kernelLockStrategy() === null && 'kernel lock unavailable' };
const MODE_A = 'a'.repeat(64);
const MODE_B = 'b'.repeat(64);
const START = Date.UTC(2026, 11, 16, 12);
const clean = {
  outcome: 'alive',
  attempts: [{ form: 'flagged', status: 0, marker: true, completion: 'closed' }],
  witness: { status: 'observed', exit: 0, completion: 'closed' },
};
const interrupted = { ...clean, witness: { completion: 'timeout' } };
const unexpected = () => assert.fail('unexpected callback');

function fixture() {
  const tree = makeTempTree('setup-transaction-');
  const root = path.join(tree, 'record');
  const codexHome = path.join(tree, 'codex');
  const marker = path.join(codexHome, '.sandbox', 'setup_marker.json');
  const accounts = path.join(codexHome, '.sandbox-secrets', 'sandbox_users.json');
  for (const file of [marker, accounts]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}', 'utf8');
  }
  const setupKey = createHash('sha256').update(tree).digest('hex');
  const file = path.join(root, `${setupKey}.json`);
  let time = START;
  let token = 0;
  const options = {
    setupKey, modeKey: MODE_A, codexHome, root, waitMs: 0, pauseMs: () => 25,
    deadline: startStartupDeadline({ clock: () => 0 }), now: () => time, newToken: () => `token-${++token}`,
  };
  const run = (callbacks, overrides) => runSandboxSetupTransaction({ ...options, ...overrides }, {
    check: () => clean, admit: () => ({ runFolder: 'test-run', value: 'admitted' }), ...callbacks,
  });
  const record = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const advance = (ms) => { time += ms; };
  return { root, file, marker, accounts, run, options, record, advance };
}

function assertReady(record, modes = []) {
  assert.equal(record.state, 'ready');
  if (modes.length === 0) assert.equal(record.positives, null);
  else assert.deepEqual(Object.keys(record.positives.modes), modes);
}

test('the installed refresh API exits before resolving identity on unsupported platforms', async (t) => {
  t.mock.method(os, 'platform', () => 'linux');
  const env = { get CODEX_HOME() { assert.fail('unsupported refresh resolved identity'); } };
  const root = path.join(makeTempTree('setup-unsupported-'), 'record');
  assert.deepEqual(await refreshSandboxSetup({ env, root, waitMs: 0 }, { check: unexpected }), { state: 'unsupported' });
  assert.equal(fs.existsSync(root), false);
});

test('a publishable miss replaces the record twice and a hit does not write or check', supported, async (t) => {
  const { run, record, file, marker, accounts, advance } = fixture();
  // Seed mode A so the measured miss for mode B reads an existing record both times.
  assert.deepEqual((await run()).publication, { state: 'published' });
  const read = fs.readSync;
  const stat = fs.statSync;
  const rename = fs.renameSync;
  const metadataReads = [];
  let reads = 0;
  let replacements = 0;
  let checks = 0;
  t.mock.method(fs, 'readSync', (...args) => { reads += 1; return read(...args); });
  t.mock.method(fs, 'statSync', (target, ...args) => {
    if (target === marker || target === accounts) metadataReads.push(target);
    return stat(target, ...args);
  });
  t.mock.method(fs, 'renameSync', (...args) => {
    const result = rename(...args);
    if (args[1] === file) replacements += 1;
    return result;
  });
  const assertPending = async () => {
    const onDisk = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    assert.equal(onDisk.state, 'pending');
    assert.equal(onDisk.token, 'token-2');
    assert.equal(onDisk.positives, null);
  };
  const checked = await run({
    async check() { checks += 1; await assertPending(); return clean; },
    async admit(input) {
      assert.deepEqual(input, { source: 'live', result: clean });
      await assertPending();
      return { runFolder: 'new-run', value: 'registered' };
    },
  }, { modeKey: MODE_B });
  assert.deepEqual(checked, { state: 'checked', result: clean, value: 'registered', publication: { state: 'published' } });
  assert.deepEqual({ reads, replacements, checks }, { reads: 2, replacements: 2, checks: 1 });
  const onDisk = record();
  assertReady(onDisk, [MODE_A, MODE_B]);
  const before = fs.readFileSync(file, 'utf8');
  reads = 0;
  replacements = 0;
  checks = 0;
  metadataReads.length = 0;
  // Matching setup metadata stays eligible even after a year.
  advance(365 * 24 * 60 * 60 * 1000);
  const observation = onDisk.positives.modes[MODE_A];
  const hit = await run({
    check() { checks += 1; return clean; },
    admit(input) {
      assert.deepEqual(input, { source: 'record', observation });
      return { runFolder: 'hit-run', value: 'hit-admitted' };
    },
  });
  assert.deepEqual(hit, { state: 'hit', value: 'hit-admitted', observation });
  assert.deepEqual({ reads, replacements, checks }, { reads: 1, replacements: 0, checks: 0 });
  assert.deepEqual(metadataReads, [marker, accounts]);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('a UTF-8 witness survives publication and a record hit', supported, async () => {
  const { run } = fixture();
  const witness = { ...clean.witness, detail: 'test witness π', samples: ['日本語'] };
  const checked = await run({ check: () => ({ ...clean, witness }) });
  assert.deepEqual(checked.publication, { state: 'published' });

  const hit = await run({ check: unexpected });
  assert.equal(hit.state, 'hit');
  assert.deepEqual(hit.observation.witness, witness);
});

test('a fingerprint change drops both positives and checks live', supported, async () => {
  const { run, marker, record } = fixture();
  await run();
  await run({}, { modeKey: MODE_B });
  assertReady(record(), [MODE_A, MODE_B]);
  fs.appendFileSync(marker, 'generation change', 'utf8');
  assert.equal((await run()).state, 'checked');
  assertReady(record(), [MODE_A]);
  assert.equal((await run({}, { modeKey: MODE_B })).state, 'checked');
});

for (const [label, reason, callbacks] of [
  ['a check without a run folder', 'no-run-folder', () => ({ admit: () => ({ value: 'admitted' }) })],
  ['a fingerprint changed during the check', 'fingerprint-changed', ({ marker }) => ({
    check() { fs.appendFileSync(marker, 'changed during check', 'utf8'); return clean; },
  })],
  ['an incomplete fingerprint', 'fingerprint-changed', ({ accounts }) => {
    fs.unlinkSync(accounts);
    return {};
  }],
  ['an unstarted witness', 'probe-not-reusable', () => ({
    check: () => ({ ...clean, witness: { status: 'unsafe-path', completion: null } }),
  })],
]) {
  test(`${label} leaves a ready record and the next entry checks immediately`, supported, async () => {
    const data = fixture();
    const result = await data.run(callbacks(data));
    assert.equal(result.state, 'checked');
    assert.equal(result.value, 'admitted');
    assert.deepEqual(result.publication, { state: 'skipped', reason });
    assertReady(data.record());
    assert.equal((await data.run()).state, 'checked');
  });
}

test('a non-publishable miss clears retained sibling positives', supported, async () => {
  const { run, record } = fixture();
  await run();
  assertReady(record(), [MODE_A]);
  const result = await run({ admit: () => ({ value: 'refused' }) }, { modeKey: MODE_B });
  assert.equal(result.state, 'checked');
  assert.deepEqual(result.publication, { state: 'skipped', reason: 'no-run-folder' });
  assertReady(record());
});

test('a token replaced during admission is left byte-identical', supported, async () => {
  const { file, record, run } = fixture();
  let replacement;
  const result = await run({
    admit() {
      replacement = JSON.stringify({ ...record(), token: 'other-holder' });
      fs.writeFileSync(file, replacement, 'utf8');
      return { runFolder: 'run', value: 'registered' };
    },
  });
  assert.deepEqual(result, {
    state: 'checked', result: clean, value: 'registered', publication: { state: 'skipped', reason: 'pending-replaced' },
  });
  assert.equal(fs.readFileSync(file, 'utf8'), replacement);
});

test('a refused admission clears pending and rethrows the original error', supported, async () => {
  const { run, record } = fixture();
  const failure = new Error('busy tree');
  await assert.rejects(run({ admit() { throw failure; } }), (error) => error === failure);
  assertReady(record());
  assert.equal((await run()).state, 'checked');
});

for (const phase of ['pending', 'final', 'final without positives']) {
  test(`a failed ${phase} write observes the admission boundary`, supported, async (t) => {
    const { file, run, record } = fixture();
    const rename = fs.renameSync;
    const failure = Object.assign(new Error('write refused'), { code: 'EIO' });
    let replacements = 0;
    t.mock.method(fs, 'renameSync', (...args) => {
      if (args[1] === file && ++replacements === (phase === 'pending' ? 1 : 2)) throw failure;
      return rename(...args);
    });
    if (phase === 'pending') {
      assert.deepEqual(await run({ check: unexpected, admit: unexpected }), { state: 'storage-failed', error: failure });
      assert.equal(fs.existsSync(file), false);
    } else {
      const callbacks = phase === 'final without positives' ? { admit: () => ({ value: 'admitted' }) } : {};
      assert.deepEqual(await run(callbacks), {
        state: 'checked', result: clean, value: 'admitted', publication: { state: 'failed', error: failure },
      });
      if (phase === 'final') {
        assertReady(record());
        assert.equal(replacements, 3);
      } else {
        assert.equal(record().state, 'pending');
        assert.equal(replacements, 2);
      }
    }
  });
}

test('a positive builder TypeError is reported and the next entry checks live immediately', supported, async () => {
  const { run, record } = fixture();
  const result = await run({ admit: () => ({ runFolder: 'x'.repeat(1025), value: 'registered' }) });
  assert.equal(result.state, 'checked');
  assert.equal(result.value, 'registered');
  assert.equal(result.publication.state, 'failed');
  assert.ok(result.publication.error instanceof TypeError);
  assertReady(record());
  assert.equal((await run()).state, 'checked');
});

test('a positive exceeding the on-disk byte limit leaves ready and the next entry checks live immediately', supported, async () => {
  const { run, record } = fixture();
  let evidence = Array(1800).fill(0);
  for (let depth = 0; depth < 15; depth += 1) evidence = { nested: evidence };
  const result = await run({ check: () => ({ ...clean, witness: { ...clean.witness, evidence } }) });
  assert.equal(result.state, 'checked');
  assert.equal(result.value, 'admitted');
  assert.equal(result.publication.state, 'failed');
  assert.match(result.publication.error.message, /on-disk byte limit/);
  assertReady(record());
  assert.equal((await run()).state, 'checked');
});

test('when both final writes fail, the positive error is preserved and pending remains byte-identical', supported, async (t) => {
  const { file, run, record } = fixture();
  const rename = fs.renameSync;
  const publicationError = Object.assign(new Error('positive write refused'), { code: 'EIO' });
  const fallbackError = Object.assign(new Error('ready write refused'), { code: 'EIO' });
  let replacements = 0;
  let pending;
  t.mock.method(fs, 'renameSync', (...args) => {
    if (args[1] === file && ++replacements > 1) throw replacements === 2 ? publicationError : fallbackError;
    return rename(...args);
  });
  assert.deepEqual(await run({
    check() { pending = fs.readFileSync(file, 'utf8'); return clean; },
  }), {
    state: 'checked', result: clean, value: 'admitted', publication: { state: 'failed', error: publicationError },
  });
  assert.equal(replacements, 3);
  assert.equal(record().state, 'pending');
  assert.equal(fs.readFileSync(file, 'utf8'), pending);
});

test('the fallback leaves a token replaced during positive publication byte-identical', supported, async (t) => {
  const { file, run, record } = fixture();
  const rename = fs.renameSync;
  const failure = Object.assign(new Error('positive write refused'), { code: 'EIO' });
  let replacements = 0;
  let replacement;
  t.mock.method(fs, 'renameSync', (...args) => {
    if (args[1] === file && ++replacements === 2) {
      replacement = JSON.stringify({ ...record(), token: 'other-holder' });
      fs.writeFileSync(file, replacement, 'utf8');
      throw failure;
    }
    return rename(...args);
  });
  const { publication } = await run();
  assert.equal(publication.state, 'failed');
  assert.equal(publication.error, failure);
  assert.equal(replacements, 2);
  assert.equal(fs.readFileSync(file, 'utf8'), replacement);
});

test('a non-ENOENT read error ends before a check or write', supported, async (t) => {
  const { file, run, record } = fixture();
  await run();
  const original = record();
  const open = fs.openSync;
  const failure = Object.assign(new Error('read refused'), { code: 'EACCES' });
  const mock = t.mock.method(fs, 'openSync', (...args) => {
    if (args[0] === file && args[1] === 'r') throw failure;
    return open(...args);
  });
  assert.deepEqual(await run({ check: unexpected, admit: unexpected }), { state: 'storage-failed', error: failure });
  mock.mock.restore();
  assert.deepEqual(record(), original);
});

test('an oversized record is read at most once to the byte limit plus one', supported, async (t) => {
  const { file, root, run, record } = fixture();
  fs.mkdirSync(root);
  fs.writeFileSync(file, Buffer.alloc(SANDBOX_SETUP_MAX_BYTES * 2));
  const read = fs.readSync;
  const lengths = [];
  const mock = t.mock.method(fs, 'readSync', (...args) => { lengths.push(args[3]); return read(...args); });
  const retryAt = new Date(START + SANDBOX_SETUP_COOLDOWN_MS).toISOString();
  assert.deepEqual(await run({ check: unexpected, admit: unexpected }), { state: 'deferred', retryAt, reason: 'too-large' });
  assert.deepEqual(lengths, [SANDBOX_SETUP_MAX_BYTES + 1]);
  mock.mock.restore();
  assert.equal(record().state, 'cooldown');
  assert.equal(record().cooldownReason, 'too-large');
});

test('a clean doctor refresh clears prior positives and an interrupted mode triggers cooldown', supported, async () => {
  const { run, options, record } = fixture();
  await run();
  assertReady(record(), [MODE_A]);
  const refresh = (check) => refreshSandboxSetupTransaction(options, { check });
  const results = [clean, clean];
  assert.deepEqual(await refresh(() => {
    assert.equal(record().state, 'pending');
    return results;
  }), { state: 'checked', result: results, value: undefined, publication: { state: 'skipped', reason: 'force-live' } });
  assertReady(record());
  const mixed = [clean, interrupted];
  const retryAt = new Date(START + SANDBOX_SETUP_COOLDOWN_MS).toISOString();
  assert.deepEqual(await refresh(() => mixed), { state: 'interrupted', result: mixed, retryAt });
  assert.equal(record().state, 'cooldown');
  assert.equal(record().retryAt, retryAt);
  assert.equal(record().positives, null);
  assert.deepEqual(await refresh(unexpected), { state: 'deferred', retryAt });
});

test('a refresh holds the setup lock until its callback settles and a timed-out refresh leaves the record intact', supported, async () => {
  const { file, options } = fixture();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const holder = refreshSandboxSetupTransaction(options, {
    async check() {
      entered.resolve();
      await release.promise;
      return [clean, clean];
    },
  });
  try {
    await Promise.race([entered.promise, holder]);
    const before = fs.readFileSync(file);
    const waiter = await refreshSandboxSetupTransaction({ ...options, waitMs: 40 }, { check: unexpected });
    assert.deepEqual(waiter, { state: 'contended' });
    assert.deepEqual(fs.readFileSync(file), before);
  } finally {
    release.resolve();
    await holder;
  }
  assert.equal((await holder).state, 'checked');
  const next = await refreshSandboxSetupTransaction(options, { check: () => [clean, clean] });
  assert.equal(next.state, 'checked');
});

test('a live interruption starts cooldown at detection and a cooldown entry only reads once', supported, async (t) => {
  const { run, file, record, advance } = fixture();
  const result = await run({ check() { advance(1000); return interrupted; }, admit: unexpected });
  const retryAt = new Date(START + 1000 + SANDBOX_SETUP_COOLDOWN_MS).toISOString();
  assert.deepEqual(result, { state: 'interrupted', result: interrupted, retryAt });
  assert.equal(record().state, 'cooldown');
  assert.equal(record().retryAt, retryAt);
  const before = fs.readFileSync(file, 'utf8');
  const read = fs.readSync;
  let reads = 0;
  const mock = t.mock.method(fs, 'readSync', (...args) => { reads += 1; return read(...args); });
  t.mock.method(fs, 'renameSync', unexpected);
  t.mock.method(fs, 'statSync', unexpected);
  assert.deepEqual(await run({ check: unexpected, admit: unexpected }), { state: 'deferred', retryAt });
  assert.equal(reads, 1);
  mock.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});
