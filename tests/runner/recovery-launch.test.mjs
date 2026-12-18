/** Plan_80 E17/A12/A15: frozen automatic continuation reservations. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { mock } from 'node:test';
import { withTempTree } from '../temp-tree.mjs';
import { CONFIG_PATH, disableFlags } from '../../src/home/lib/run-config.mjs';
import { writeResumeArtifacts } from '../../src/home/lib/runner/resume-launch.mjs';
import { readResumeInputs } from '../../src/home/lib/runner/resume-inputs.mjs';
import { reserveRecoveryChild } from '../../src/home/lib/runner/recovery-launch.mjs';
import { launchRows } from '../../src/home/lib/meta/launch-rows.mjs';
import { RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import {
  THREAD, STOPPED_AT, RESERVED_AT, IDENTITY, json, put, patch, directories,
  parentRun, unchanged, runGit, initRepository,
} from './recovery-fixtures.mjs';

test('the recovery child attributes a reused sandbox check to the original observing run', async () => {
  await withTempTree('recovery-sandbox-source-', async (root) => {
    const options = parentRun(root);
    const sandbox_probe = {
      outcome: 'alive', source: 'record', observed_at: '2026-10-13T04:05:06.789Z',
      observed_run: 'original-observer', witness: { status: 'observed', pythonutf8: '1', utf8_mode: 1 },
    };
    patch(options.parentDir, 'status.json', { sandbox_probe });
    const result = await reserveRecoveryChild(options);
    assert.equal(result.reserved, true);
    const child = json(result.childDir, 'status.json');
    assert.deepEqual(child.sandbox_probe, sandbox_probe);
    assert.equal(child.started_at, RESERVED_AT);
    assert.equal(child.resumed_from, 'parent');
    assert.deepEqual(launchRows(result.childDir).filter((row) => row.startsWith('Sandbox check')), [
      'Sandbox check reused from 2026-10-13T04:05:06.789Z by run original-observer. Run llm-bridge doctor for a fresh check.',
    ]);
  });
});

test('writes child status, run ID and fresh repository identity before inputs and order, parent link last', async () => {
  await withTempTree('recovery-launch-', async (tree) => {
    const root = path.join(tree, 'runs');
    fs.mkdirSync(root);
    const repo = initRepository(tree, 'recorded-repo');
    const otherRepo = initRepository(tree, 'cwd-repo');
    runGit(repo, 'commit', '--quiet', '--allow-empty', '-m', 'initial root');
    const first = runGit(repo, 'rev-parse', 'HEAD');
    const options = parentRun(root, 'parent', repo);
    const parentIdentity = { version: 1, gitCommonDir: fs.realpathSync(path.join(repo, '.git')),
      rootCommits: [first], reason: null };
    put(options.parentDir, IDENTITY, parentIdentity);
    const originalIdentity = fs.readFileSync(path.join(options.parentDir, IDENTITY));
    const orphan = runGit(repo, 'commit-tree', 'HEAD^{tree}', '-m', 'unrelated root');
    runGit(repo, 'update-ref', 'refs/heads/unrelated', orphan);
    const parentStatus = json(options.parentDir, 'status.json');
    patch(options.parentDir, 'worker.json', {
      codex: { executable: path.join(tree, 'checked codex.cmd'), version_line: 'codex-cli 0.100.0' },
    });
    const parentOrder = json(options.parentDir, 'worker.json');
    const write = fs.writeFileSync;
    const rename = fs.renameSync;
    const link = fs.linkSync;
    const writes = [];
    const recording = mock.method(fs, 'writeFileSync', (file, ...args) => {
      if (path.basename(file) === 'worker.json') {
        assert.ok(fs.existsSync(path.join(path.dirname(file), RUN_ID_FILE)));
        assert.ok(fs.existsSync(path.join(path.dirname(file), IDENTITY)));
      }
      writes.push(String(file));
      return write(file, ...args);
    });
    // OW-067 S2: status.json is published by renaming a flushed temporary over it.
    const publishing = mock.method(fs, 'renameSync', (from, to) => {
      if (to === path.join(options.parentDir, 'status.json')) {
        const { recovery } = json(path.dirname(from), path.basename(from));
        assert.ok(fs.existsSync(path.join(root, recovery.child, RUN_ID_FILE)));
        assert.ok(fs.existsSync(path.join(root, recovery.child, IDENTITY)));
      }
      writes.push(String(to));
      return rename(from, to);
    });
    const originPublishing = mock.method(fs, 'linkSync', (from, to) => {
      if (path.basename(to) === 'delivery-origin.json') writes.push(to);
      return link(from, to);
    });
    let result;
    const previousCwd = process.cwd();
    try {
      process.chdir(otherRepo);
      result = await reserveRecoveryChild(options);
    } finally {
      process.chdir(previousCwd);
      recording.mock.restore();
      publishing.mock.restore();
      originPublishing.mock.restore();
    }
    assert.equal(result.reserved, true);
    const { childDir, order } = result;
    assert.deepEqual(writes, ['status.json', RUN_ID_FILE, IDENTITY, 'delivery-origin.json', 'env.json', 'task-original.md', 'schema.json',
      'advisor-task.json', 'task.md', 'resume-note.md', 'worker.json'].map((name) => path.join(childDir, name))
      .concat(path.join(options.parentDir, 'status.json')));
    const child = json(childDir, 'status.json');
    assert.equal(child.repository_identity_expected, true);
    assert.deepEqual(json(childDir, IDENTITY), { ...parentIdentity, rootCommits: [first, orphan].sort() });
    assert.deepEqual(fs.readFileSync(path.join(options.parentDir, IDENTITY)), originalIdentity);
    for (const key of ['agent', 'slug', 'order_id', 'phase', 'task_hash', 'task_hash_scheme',
      'repo', 'advice', 'continues', 'continued_from', 'sandbox_probe']) {
      assert.deepEqual(child[key], parentStatus[key], key);
    }
    assert.equal(child.state, 'running');
    assert.equal(child.pid, process.pid);
    assert.equal(child.runner_pid, process.pid);
    assert.equal(child.process_started_at, performance.timeOrigin);
    assert.equal(child.started_at, RESERVED_AT);
    assert.notEqual(child.started_at, parentStatus.started_at);
    assert.equal(child.resumed_from, 'parent');
    assert.deepEqual(child.recovery,
      { automatic: true, attempt: 2, parent: 'parent', reserved_at: RESERVED_AT });
    for (const key of ['retry_of', 'retention', 'finished_at', 'status', 'launcher_pid']) {
      assert.equal(Object.hasOwn(child, key), false, key);
    }
    assert.equal(fs.existsSync(path.join(childDir, 'meta.json')), false);
    for (const [destination, source] of [['env.json', 'env.json'], ['task-original.md', 'task.md'],
      ['schema.json', 'schema.json'], ['advisor-task.json', 'advisor-task.json']]) {
      assert.deepEqual(fs.readFileSync(path.join(childDir, destination)),
        fs.readFileSync(path.join(options.parentDir, source)));
    }
    assert.equal(fs.readFileSync(path.join(childDir, 'resume-note.md'), 'utf8'),
      'Automatic continuation of parent after 123456 ms of session silence (Plan_80 B3).');
    assert.deepEqual(order, json(childDir, 'worker.json'));
    assert.equal(order.budget_minutes * 60000, 1102000);
    for (const key of ['agent', 'slug', 'order_id', 'repo', 'is_git_repo', 'phase',
      'silence_policy', 'recovery_policy', 'scope_new', 'profile', 'codex']) {
      assert.deepEqual(order[key], parentOrder[key], key);
    }
    assert.equal(order.launcher_pid, process.pid);
    assert.equal(order.resume.thread_id, THREAD);
    assert.equal(order.resume.resumed_from, 'parent');
    assert.deepEqual(order.args.slice(0, 2), ['exec', 'resume']);
    assert.equal(order.args[order.args.indexOf('-o') + 1], path.join(childDir, 'result.json'));
    assert.deepEqual(json(options.parentDir, 'status.json'), { ...parentStatus, recovery: {
      child: path.basename(childDir), child_run_id: json(childDir, 'run-id.json').runId,
      reserved_at: RESERVED_AT, automatic: true,
    } });
    const before = fs.readFileSync(path.join(options.parentDir, 'status.json'));
    assert.equal((await reserveRecoveryChild(options)).reason, 'already-reserved');
    assert.equal(directories(root).length, 2);
    unchanged(root, options, directories(root), before);
  });
});

test('identity publication failure propagates after startup status and before any further writes', async () => {
  await withTempTree('recovery-identity-failure-', async (root) => {
    const options = parentRun(root, 'parent', initRepository(root, 'repo'));
    const before = fs.readFileSync(path.join(options.parentDir, 'status.json'));
    const failure = Object.assign(new Error('injected identity publication failure'), { code: 'EIO' });
    const rename = fs.renameSync;
    let childDir;
    const publishing = mock.method(fs, 'renameSync', (from, to) => {
      if (path.basename(to) === IDENTITY) {
        childDir = path.dirname(to);
        throw failure;
      }
      return rename(from, to);
    });
    try {
      await assert.rejects(() => reserveRecoveryChild(options), (error) => error === failure);
    } finally {
      publishing.mock.restore();
    }
    assert.deepEqual(fs.readdirSync(childDir).sort(), [RUN_ID_FILE, 'status.json']);
    const status = json(childDir, 'status.json');
    assert.equal(status.state, 'running');
    assert.equal(status.repository_identity_expected, true);
    assert.deepEqual(fs.readFileSync(path.join(options.parentDir, 'status.json')), before);
  });
});

test('arbiter recovery inherits its frozen input and source revision, including null', async () => {
  // OW-097 D4: the child replays the parent's evidence against the parent's revision.
  // Wiring order 3 gave the arbiter read-only resume arguments, so the real path is exercised.
  for (const source_revision of ['ab'.repeat(20), null]) {
    await withTempTree('recovery-arbiter-', async (root) => {
      const options = parentRun(root);
      const { parentDir } = options;
      const role = { agent: 'codex-arbiter', phase: 'advice' };
      patch(parentDir, 'status.json', { ...role, source_revision });
      patch(parentDir, 'worker.json', role);
      const input = 'arbiter-input.json';
      fs.writeFileSync(path.join(parentDir, input), '\ufeff{\r\n "evidence" : ["caf\u00e9"]\r\n}\r\n', 'utf8');

      const result = await reserveRecoveryChild(options);
      assert.equal(result.reserved, true, JSON.stringify(result));
      assert.ok(result.order.args.includes('sandbox_mode=read-only'));
      assert.equal(json(result.childDir, 'status.json').source_revision, source_revision);
      assert.deepEqual(fs.readFileSync(path.join(result.childDir, input)), fs.readFileSync(path.join(parentDir, input)));
    });
  }
});

const refusals = [
  ['not-allowed', (o) => { o.meta = undefined; }],
  ['not-allowed', (o) => { o.meta.continuation_eligibility.automatic.allowed = 'true'; }],
  ['parent-status-unreadable', (o) => fs.writeFileSync(path.join(o.parentDir, 'status.json'), '{')],
  ['parent-status-unreadable', (o) => put(o.parentDir, 'status.json', null)],
  ['already-reserved', (o) => patch(o.parentDir, 'status.json', { recovery: null })],
  ['recovery-budget-missing', (o) => fs.writeFileSync(path.join(o.parentDir, 'worker.json'), '{')],
  ...[undefined, 0, -1, 1.5, '1102000'].map((budget_ms) =>
    ['recovery-budget-missing', (o) => patch(o.parentDir, 'worker.json', { recovery_policy: { budget_ms } })]),
  ['inputs-unusable', (o) => fs.writeFileSync(path.join(o.parentDir, 'schema.json'), '{'),
    { reasons: ['artifact-malformed:schema.json'] }],
  ['inputs-unusable', (o) => patch(o.parentDir, 'worker.json', { repo: path.join(o.parentDir, 'other-repo') }),
    { reasons: ['repo-mismatch'] }],
  ['thread-not-fresh', (o) => { o.readSession = () => ({ state: 'missing', reason: 'test' }); },
    { violation: 'thread-unreadable', values: { state: 'missing', reason: 'test' } }],
  ['thread-not-fresh', (o) => { o.readSession = () => ({ state: 'observed', last_record_at: RESERVED_AT }); },
    { violation: 'thread-advanced-after-stop', values: { recordedAt: STOPPED_AT, currentAt: RESERVED_AT } }],
  ['thread-not-fresh', (o) => { o.meta.stop.session.last_record_at = 'unknown'; }],
  ...['{', 'null', '[]', '42', '"string"'].map((text) =>
    ['environment-missing', (o) => fs.writeFileSync(path.join(o.parentDir, 'env.json'), text)]),
  ['arguments-invalid', (o) => patch(o.parentDir, 'status.json', { agent: 'unsupported-agent' })],
  ['arguments-unsafe', (o) => { o.platform = 'win32'; }, undefined, 'parent%unsafe'],
];

for (const [index, [reason, arrange, details, name]] of refusals.entries()) {
  test(`refusal ${index + 1}: ${reason} creates no folder and writes nothing`, async () => {
    await withTempTree('recovery-refusal-', async (root) => {
      const options = parentRun(root, name);
      arrange(options);
      const beforeDirs = directories(root);
      const beforeStatus = fs.readFileSync(path.join(options.parentDir, 'status.json'));
      const writes = mock.method(fs, 'writeFileSync', () => { assert.fail('refusal wrote a file'); });
      // OW-067 S2: run records are published by rename, so a refusal must not rename either.
      const publishes = mock.method(fs, 'renameSync', () => { assert.fail('refusal published a record'); });
      let result;
      try { result = await reserveRecoveryChild(options); } finally {
        writes.mock.restore();
        publishes.mock.restore();
      }
      assert.equal(result.reserved, false);
      assert.equal(result.reason, reason);
      if (details) assert.deepEqual(result.details, details);
      if (reason === 'arguments-invalid') assert.equal(typeof result.details.message, 'string');
      if (reason === 'arguments-unsafe') assert.match(result.details.argument, /%/);
      unchanged(root, options, beforeDirs, beforeStatus);
    });
  });
}

test('missing files refuse at their boundary', async () => {
  for (const [name, reason] of [['status.json', 'parent-status-unreadable'],
    ['worker.json', 'recovery-budget-missing'], ['env.json', 'environment-missing']]) {
    await withTempTree('recovery-missing-', async (root) => {
      const options = parentRun(root);
      const before = fs.readFileSync(path.join(options.parentDir, 'status.json'));
      const read = fs.readFileSync;
      const missing = mock.method(fs, 'readFileSync', (file, ...args) => {
        if (file === path.join(options.parentDir, name)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return read(file, ...args);
      });
      let result;
      try { result = await reserveRecoveryChild(options); } finally { missing.mock.restore(); }
      assert.equal(result.reason, reason);
      unchanged(root, options, ['parent'], before);
    });
  }
});

test('refusals preserve a-g precedence when later evidence is also unusable', async () => {
  await withTempTree('recovery-precedence-', async (root) => {
    const options = parentRun(root);
    const checks = [
      () => patch(options.parentDir, 'status.json', { agent: 'unsupported-agent' }),
      () => put(options.parentDir, 'env.json', null),
      () => { options.readSession = () => ({ state: 'missing' }); },
      () => fs.writeFileSync(path.join(options.parentDir, 'schema.json'), '{'),
      () => patch(options.parentDir, 'worker.json', { recovery_policy: {} }),
      () => patch(options.parentDir, 'status.json', { recovery: {} }),
      () => fs.writeFileSync(path.join(options.parentDir, 'status.json'), '{'),
      () => { options.meta.continuation_eligibility.automatic.allowed = false; },
    ];
    const reasons = ['arguments-invalid', 'environment-missing', 'thread-not-fresh', 'inputs-unusable',
      'recovery-budget-missing', 'already-reserved', 'parent-status-unreadable', 'not-allowed'];
    for (const [index, arrange] of checks.entries()) {
      arrange();
      const before = fs.readFileSync(path.join(options.parentDir, 'status.json'));
      assert.equal((await reserveRecoveryChild(options)).reason, reasons[index]);
      unchanged(root, options, ['parent'], before);
    }
  });
});

test('parent flags override current hooks configuration even when reading it for marking', async () => {
  await withTempTree('recovery-flags-', async (root) => {
    const options = parentRun(root);
    const today = { hooks: false, plugins: true };
    assert.ok(disableFlags(today).some((arg, i, args) => args[i - 1] === '--disable' && arg === 'hooks'));
    const read = fs.readFileSync;
    let configReads = 0;
    const config = mock.method(fs, 'readFileSync', (file, ...args) => {
      if (file === CONFIG_PATH) { configReads += 1; return JSON.stringify(today); }
      return read(file, ...args);
    });
    let result;
    try { result = await reserveRecoveryChild(options); } finally { config.mock.restore(); }
    assert.equal(result.reserved, true);
    assert.equal(configReads, 1);
    assert.equal(result.order.args.some((arg, i, args) => args[i - 1] === '--disable' && arg === 'hooks'), false);
    assert.ok(result.order.args.some((arg, i, args) => args[i - 1] === '--disable' && arg === 'plugins'));
  });
});

test('same-second collision rebuilds argv for the actual child folder', async () => {
  await withTempTree('recovery-collision-', async (root) => {
    const options = parentRun(root);
    const mkdir = fs.mkdirSync;
    let collided;
    const collision = mock.method(fs, 'mkdirSync', (dir, settings) => {
      if (!settings && !collided && path.dirname(dir) === root) {
        collided = dir;
        mkdir(dir);
        throw Object.assign(new Error('same-second collision'), { code: 'EEXIST' });
      }
      return mkdir(dir, settings);
    });
    let result;
    try { result = await reserveRecoveryChild(options); } finally { collision.mock.restore(); }
    assert.equal(result.reserved, true);
    assert.equal(result.childDir, collided + '-2');
    assert.equal(result.order.args[result.order.args.indexOf('-o') + 1], path.join(result.childDir, 'result.json'));
    assert.equal(json(options.parentDir, 'status.json').recovery.child, path.basename(result.childDir));
    assert.deepEqual(fs.readdirSync(collided), []);
  });
});

for (const [kind, silence] of [['Bad Kind', undefined], [42, Infinity], [null, '123'], [undefined, NaN]]) {
  test(`unknown situation ${String(kind)} uses fallback and omits non-finite silence`, async () => {
    await withTempTree('recovery-kind-', async (root) => {
      const options = parentRun(root);
      options.meta.situation = { kind, silence_ms: silence };
      const inputs = readResumeInputs(options.parentDir).inputs;
      const expected = path.join(root, 'expected');
      fs.mkdirSync(expected);
      writeResumeArtifacts({ runDir: expected, inputs, situationKind: 'evidence-unknown', note: 'expected' });
      const result = await reserveRecoveryChild(options);
      assert.equal(result.reserved, true);
      assert.deepEqual(fs.readFileSync(path.join(result.childDir, 'task.md')),
        fs.readFileSync(path.join(expected, 'task.md')));
      assert.equal(fs.readFileSync(path.join(result.childDir, 'resume-note.md'), 'utf8'),
        'Automatic continuation of parent (Plan_80 B3).');
    });
  });
}

test('optional child status fields remain absent when absent from the parent', async () => {
  await withTempTree('recovery-optional-', async (root) => {
    const options = parentRun(root);
    const status = json(options.parentDir, 'status.json');
    for (const key of ['advice', 'continues', 'continued_from', 'sandbox_probe']) delete status[key];
    put(options.parentDir, 'status.json', status);
    const result = await reserveRecoveryChild(options);
    assert.equal(result.reserved, true);
    const child = json(result.childDir, 'status.json');
    for (const key of ['advice', 'continues', 'continued_from', 'sandbox_probe']) {
      assert.equal(Object.hasOwn(child, key), false, key);
    }
  });
});
