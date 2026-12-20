/** OW-074 D3: the pass decision must prove a model change before it can order another run. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { passDecision } from '../../src/home/lib/runner/pass-gate.mjs';
import { EXIT } from '../../src/home/lib/runner/exit-codes.mjs';
import { TASK_HASH_SCHEME } from '../../src/home/lib/meta/chain.mjs';
import { taskFingerprint } from '../../src/home/lib/write-meta.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const failedModel = 'recorded-model';
const nextModel = 'different-model';
const named = 'C';
const taskText = 'Inspect the repository.';
const stopFact = { kind: 'capacity-then-silence', version: 1 };
const modelsFor = (model, fields = {}) => ({ scout: { model, ...fields } });
const legacyFixtures = new URL('../meta/fixtures/capacity-silence/', import.meta.url);
const deadlineReason = 'run stopped on its deadline after 900018 ms';

function fixture(t) {
  const projectRunsRoot = makeTempTree('retry-proof-');
  t.after(() => removeTempTree(projectRunsRoot));
  const repoRoot = path.join(projectRunsRoot, 'repo');
  const opts = { agent: 'codex-scout', phase: 'default', orderId: 'original', slug: 'review', continue: true };
  const input = {
    opts, projectRunsRoot, repoRoot, taskText, attachAt: () => null, runEnv: { models: modelsFor(nextModel) },
    header: { grant: { kind: 'retry', run: named, reason: 'repeat the previous pass' } },
  };

  function run(name, outcome, { status, meta } = {}) {
    const dir = path.join(projectRunsRoot, name);
    fs.mkdirSync(dir);
    const legacy = outcome === 'legacy-silence';
    const frozen = legacy
      ? JSON.parse(fs.readFileSync(new URL('incident.status.json', legacyFixtures), 'utf8')) : {};
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({
      ...frozen, repo: repoRoot, state: 'finished', pid: null, agent: opts.agent, phase: opts.phase,
      order_id: opts.orderId, slug: opts.slug, task_hash: taskFingerprint(taskText), task_hash_scheme: TASK_HASH_SCHEME,
      ...status,
    }), 'utf8');
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
      status: outcome === 'CAPACITY' ? 'CAPACITY' : 'FAIL',
      result_ok: false,
      ...(legacy ? { reason: deadlineReason } : {}),
      ...(outcome === 'silence' ? { stop_fact: stopFact } : {}),
      profile: { model: failedModel, effort: 'low' },
      ...meta,
    }), 'utf8');
    if (legacy) {
      const events = fs.readFileSync(new URL('incident.events.jsonl', legacyFixtures), 'utf8');
      fs.writeFileSync(path.join(dir, 'events.jsonl'), events, 'utf8');
    }
    return dir;
  }

  function contents() {
    return fs.readdirSync(projectRunsRoot).sort().map((name) => {
      const dir = path.join(projectRunsRoot, name);
      return [name, fs.readdirSync(dir).sort().map((file) => [file, fs.readFileSync(path.join(dir, file))])];
    });
  }

  async function refuse(overrides = {}) {
    const before = contents();
    const { refusal } = await passDecision({ ...input, ...overrides });
    assert.equal(refusal?.action, 'grant-decision');
    assert.equal(refusal.exit, EXIT.USAGE);
    assert.match(refusal.text, /The run folder was not created; quota was not spent\./u);
    assert.deepEqual(contents(), before);
    return refusal.text;
  }

  return { input, run, contents, refuse };
}

for (const outcome of ['silence', 'legacy-silence']) {
  test(`${outcome}: the same grant is admitted once the pinned model changes`, async (t) => {
    const { input, run, contents, refuse } = fixture(t);
    run(named, outcome);
    const before = contents();
    input.runEnv.models = modelsFor(failedModel);
    const forged = { grant: { ...input.header.grant, reason: `already switched to ${nextModel}` } };
    const text = await refuse({ header: forged });
    assert.equal(text, await refuse());
    assert.match(text, /failed model: recorded-model, next model: recorded-model/u);
    assert.match(text, /\/llm-bridge:model.*present the same retry: grant again/u);

    input.runEnv.models = modelsFor(nextModel);
    const result = await passDecision({ ...input, header: forged });
    assert.equal(result.refusal, undefined, result.refusal?.text);
    assert.equal(result.retryOf, named);
    assert.equal(result.profile.model, nextModel);
    assert.ok(Object.isFrozen(result.profile));
    assert.deepEqual(contents(), before);
  });
}

for (const [label, models, diagnostic] of [
  ['different effort only', modelsFor(failedModel, { effort: 'high' }),
    /failed model: recorded-model, next model: recorded-model/u],
  ['different speed only', modelsFor(failedModel, { speed: 'fast' }),
    /failed model: recorded-model, next model: recorded-model/u],
  ['Codex default', {}, /failed model: recorded-model, next model: unknown.*role has no pinned model/u],
  ['unresolved family', modelsFor(nextModel, { family: 'fixture-family' }),
    /failed model: recorded-model, next model: unknown.*role has no pinned model/u],
  ['malformed next model', modelsFor('bad\u007fmodel'),
    /failed model: recorded-model, next model: unknown.*role has no pinned model/u],
]) {
  test(`an overload FAIL refuses a retry with ${label}`, async (t) => {
    const { run, refuse } = fixture(t);
    run(named, 'silence');
    const text = await refuse({ runEnv: { models } });
    assert.match(text, diagnostic);
    assert.match(text, /present the same retry: grant again/u);
    assert.doesNotMatch(text, /bad|fixture-family/u);
  });
}

test('absent and malformed recorded models are unknown and cannot prove a change', async (t) => {
  const { run, refuse } = fixture(t);
  const dir = run(named, 'silence');
  for (const profile of [undefined, {}, { model: 4 }, { model: '' }, { model: ' leaked-model ' },
    { model: 'leaked-\u0085model' }]) {
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ status: 'FAIL', stop_fact: stopFact, profile }), 'utf8');
    const text = await refuse();
    assert.match(text, /failed model: unknown, next model: different-model.*proof is impossible.*submit a new order later/u);
    assert.doesNotMatch(text, /leaked/u);
  }
});

for (const first of ['CAPACITY', 'silence']) {
  for (const second of ['CAPACITY', 'silence']) {
    test(`${first} then ${second} refuses another retry even on a different model`, async (t) => {
      const { run, refuse } = fixture(t);
      run('B', first);
      run(named, second, { status: { retry_of: 'B' } });
      assert.match(await refuse(), /run C and its preceding retry target were both stopped by an overloaded model/u);
    });
  }
}

for (const [label, outcome, orderId] of [
  ['an ordinary FAIL', 'plain-fail', 'original'],
  ['an overload in another order', 'legacy-silence', 'other'],
]) {
  test(`${label} breaks the overload pair and hides earlier retry links`, async (t) => {
    const { input, run } = fixture(t);
    run('A', 'CAPACITY');
    run('B', outcome, { status: { retry_of: 'A', order_id: orderId } });
    run(named, 'silence', { status: { retry_of: 'B' } });
    const result = await passDecision(input);
    assert.equal(result.retryOf, named, result.refusal?.text);
    assert.equal(result.profile.model, nextModel);
  });
}

for (const [label, predecessor, unreadable] of [
  ['missing', 'B', false],
  ['self-naming', named, false],
  ['non-bare', '../B', false],
  ['unreadable', 'B', true],
]) {
  test(`a ${label} predecessor refuses before model proof`, async (t) => {
    const { run, refuse } = fixture(t);
    if (unreadable) fs.writeFileSync(path.join(run('B', 'CAPACITY'), 'meta.json'), 'invalid JSON', 'utf8');
    run(named, 'silence', { status: { retry_of: predecessor } });
    const text = await refuse({ runEnv: { models: {} } });
    assert.ok(text.includes(`lacks readable overload evidence for predecessor ${JSON.stringify(predecessor)}.`), text);
    assert.match(text, /Submit a new order/u);
  });
}

test('a started retry attaches without consulting the current models', async (t) => {
  const { input, run } = fixture(t);
  run(named, 'silence');
  run('D', 'plain-fail', { status: { retry_of: named } });
  const result = await passDecision({
    ...input,
    runEnv: { get models() { assert.fail('an attached retry already uses its original profile'); } },
    attachAt: ({ retryRun, chain }) => {
      assert.equal(retryRun, named);
      assert.deepEqual(chain, [named, 'D']);
      return EXIT.FAIL;
    },
  });
  assert.deepEqual(result, { exitCode: EXIT.FAIL });
});

test('a fresh decision requires an explicit model map and reads an opts getter only once', async (t) => {
  const { input } = fixture(t);
  const fresh = { ...input, header: {}, opts: { ...input.opts, continue: false } };
  await assert.rejects(passDecision({ ...fresh, runEnv: {} }), { name: 'TypeError', message: /model map/u });
  let resolutions = 0;
  const decision = await passDecision({
    ...fresh,
    opts: { ...fresh.opts, get models() { resolutions++; return modelsFor(nextModel); } },
    runEnv: { get models() { assert.fail('opts supplies the model map'); } },
  });
  assert.equal(decision.profile.model, nextModel);
  assert.equal(resolutions, 1);
});

test('ordinary fresh admission reads no overload evidence with zero or thirty unrelated runs', async (t) => {
  const { input, run } = fixture(t);
  const originalRead = fs.readFileSync;
  const reads = t.mock.method(fs, 'readFileSync', originalRead);
  for (const count of [0, 30]) {
    if (count) {
      for (let i = 0; i < count; i++) {
        run(`other-${i}`, 'plain-fail', {
          status: { order_id: `other-${i}`, slug: `other-${i}`, task_hash: taskFingerprint(`unrelated-${i}`) },
        });
      }
    }
    reads.mock.resetCalls();
    let resolutions = 0;
    const result = await passDecision({
      ...input, header: {}, opts: { ...input.opts, continue: false },
      runEnv: { get models() { resolutions++; return modelsFor(nextModel); } },
    });
    assert.deepEqual(result.chain, []);
    assert.equal(result.profile.model, nextModel);
    assert.equal(resolutions, 1);
    const files = reads.mock.calls.map(({ arguments: [file] }) => path.basename(file));
    // Chain discovery already reads the status of each candidate. Admission adds no other read.
    assert.deepEqual(files, Array(count).fill('status.json'));
  }
});
