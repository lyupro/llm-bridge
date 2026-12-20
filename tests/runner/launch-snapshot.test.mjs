import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { before, test } from 'node:test';
import { ENV_KEYS } from '../../src/home/lib/package-identity.mjs';
import { arbiterPolicy } from '../../src/home/lib/meta/arbiter-policy.mjs';
import { runProfile } from '../../src/home/lib/runner/codex-args.mjs';
import { makeTempTree } from '../temp-tree.mjs';

let fixtureRoot;
let buildLaunchSnapshot;
let buildLaunchPayload;
let writeResumeBytes;
let writeRunBytesAtomic;
let writeRunJsonAtomic;
let writeWorkerOrder;
let resolveSilencePolicy;
let resolveRecoveryPolicy;
let resolveWatchdogArming;
let agentRole;
let isolationFlags;
let runEnv;
let recoveryBrake;

before(async () => {
  fixtureRoot = makeTempTree('launch-snapshot-');
  const previous = process.env[ENV_KEYS.home];
  process.env[ENV_KEYS.home] = path.join(fixtureRoot, 'home');
  try {
    // Capture the launcher's values to pass into snapshot assembly in either process.
    const env = await import('../../src/home/lib/runner/run-env.mjs');
    env.loadRunEnv();
    isolationFlags = [...env.CLEAN_ENV];
    runEnv = structuredClone(env.RUN_ENV);
    recoveryBrake = { key: 'LLM_BRIDGE_AUTO_RECOVERY', value: 'off', source: 'env' };
    ({ buildLaunchSnapshot } = await import('../../src/home/lib/runner/launch-snapshot.mjs'));
    ({ buildLaunchPayload } = await import('../../src/home/lib/runner/launch-payload.mjs'));
    ({ writeResumeBytes } = await import('../../src/home/lib/runner/resume-launch.mjs'));
    ({ writeRunBytesAtomic, writeRunJsonAtomic } = await import('../../src/home/lib/atomic-json.mjs'));
    ({ writeWorkerOrder } = await import('../../src/home/lib/runner/worker-order.mjs'));
    ({ resolveSilencePolicy } = await import('../../src/home/lib/silence-policy.mjs'));
    ({ resolveRecoveryPolicy } = await import('../../src/home/lib/recovery-policy.mjs'));
    ({ resolveWatchdogArming } = await import('../../src/home/lib/silence-watchdog-arming.mjs'));
    ({ agentRole } = await import('../../src/home/lib/agents.mjs'));
  } finally {
    if (previous === undefined) delete process.env[ENV_KEYS.home];
    else process.env[ENV_KEYS.home] = previous;
  }
});

const jsonText = (value) => `${JSON.stringify(value, null, 2)}\n`;

function assertDeepFrozen(value) {
  if (!value || typeof value !== 'object' || Buffer.isBuffer(value)) return;
  assert.ok(Object.isFrozen(value));
  for (const child of Object.values(value)) assertDeepFrozen(child);
}

function writeLegacyArtifacts(dir, input, payload) {
  const write = (name, text) => fs.writeFileSync(path.join(dir, name), text, 'utf8');
  if (!input.resumedFrom) {
    if (payload.reviewScope) {
      const { label, diffCommand, files } = payload.reviewScope;
      write('scope.txt', [label, diffCommand, ...files, ''].join('\n'));
    }
    if (input.opts.agent === 'codex-scout') write('questions.json', jsonText(payload.questions));
    if (input.advisorTask) write('advisor-task.json', jsonText(input.advisorTask));
    if (input.arbiterInput) writeRunJsonAtomic(path.join(dir, 'arbiter-input.json'), input.arbiterInput.input);
    if (input.opts.agent === 'codex-build') write('scope.txt', `${input.opts.scopePatterns.join('\n')}\n`);
  }
  write('env.json', jsonText(input.runEnv));
  if (input.resumedFrom) {
    writeResumeBytes(dir, payload.resumeBytes);
  } else {
    write('task.md', payload.taskMarkdown);
    write('schema.json', payload.schemaText);
  }
}

function legacyOrderFields(input, payload, launcherPid) {
  const { opts, repoRoot, isGitRepo, runEnv, recoveryBrake } = input;
  const { agent, phase } = opts;
  const silencePolicy = resolveSilencePolicy(agent, phase);
  return {
    agent,
    slug: opts.slug,
    orderId: opts.orderId,
    repo: repoRoot,
    isGitRepo,
    launcherPid,
    phase,
    budgetMinutes: runEnv.budgets[agentRole(agent)][phase],
    silencePolicy,
    recoveryPolicy: {
      ...resolveRecoveryPolicy(agent, phase),
      brake: recoveryBrake,
      watchdog: resolveWatchdogArming({ silencePolicy, brake: recoveryBrake }),
    },
    scopeNew: opts.scopeNewPatterns,
    profile: payload.profile,
    ...(payload.resumedWorker ? { resume: payload.resumedWorker.resume } : {}),
    args: payload.codexArgv,
  };
}

const resumeInputs = {
  agent: 'codex-advisor',
  thread_id: '98f08771-3b73-416c-9af7-823807779859',
  profile: {
    model: '', model_source: 'codex default',
    effort: 'high', effort_source: 'request',
    speed: '', speed_source: 'codex default',
  },
  files: {
    'task-original.md': 'Original résumé\r\n',
    'arbiter-input.json': '{ "legacy": true }\r\n',
    'schema.json': '{"type":"object"}\n',
    'advisor-task.json': '{"scope":null}\n',
  },
};

function fixture(name, agent, fields = {}) {
  const input = {
    taskText: 'Trace the résumé artifact.',
    repoRoot: fixtureRoot,
    isGitRepo: false,
    runDir: path.join(fixtureRoot, 'runs', name),
    isolationFlags,
    reviewScope: null,
    conventions: '## Conventions\n\nRead the résumé before replying.',
    runEnv,
    recoveryBrake,
    platform: process.platform,
    ...fields,
    opts: {
      agent,
      phase: 'default',
      slug: `snapshot-${name}`,
      orderId: `order-${name}`,
      scopePatterns: [],
      scopeNewPatterns: [],
      ...fields.opts,
    },
  };
  if (!input.resumedFrom) {
    input.profile = runProfile({ ...input.opts, models: input.opts.models || runEnv.models });
  }
  return input;
}

const baseFiles = ['env.json', 'task.md', 'schema.json'];
for (const [name, agent, fields, names] of [
  ['scout', 'codex-scout', { opts: { questions: ['Where is it stored?'] } }, ['questions.json', ...baseFiles]],
  ['build', 'codex-build', { opts: { scopePatterns: ['src/a.mjs', 'src/b.mjs'], scopeNewPatterns: ['src/b.mjs'] } },
    ['scope.txt', ...baseFiles]],
  ['review', 'codex-review', { reviewScope: {
    label: 'uncommitted changes', diffCommand: 'git diff HEAD', files: ['src/a.mjs'],
    unmeasuredSubmodules: ['modules/child'], submoduleCoverage: 'complete',
  } }, ['scope.txt', ...baseFiles]],
  ['advisor', 'codex-advisor', { opts: { phase: 'advise' }, advisorTask: { decisions: 'Keep the résumé.' } },
    ['advisor-task.json', ...baseFiles]],
  // OW-114: the arbiter input section now renders the trigger policy and the operator doubt.
  ['arbiter', 'codex-arbiter', { arbiterInput: { input: {
    evidence: [], statement: 'Check the résumé.', task: { operatorDoubt: null }, policy: arbiterPolicy('disagreement'),
  } } },
    ['arbiter-input.json', ...baseFiles]],
  ['resume', 'codex-advisor', { opts: { phase: 'advise' }, resumedFrom: 'stopped-advisor', resumeInputs, situationKind: 'evidence-unknown' },
    ['env.json', ...Object.keys(resumeInputs.files), 'task.md', 'resume-note.md']],
]) {
  test(`${name} snapshot preserves launch bytes and worker order without creating a run folder`, () => {
    const input = fixture(name, agent, fields);
    const snapshot = buildLaunchSnapshot(input);
    assert.deepEqual(buildLaunchSnapshot(input), snapshot);
    assert.equal(fs.existsSync(path.dirname(input.runDir)), false);
    assertDeepFrozen(snapshot);
    assert.equal(Object.isFrozen(input.opts.scopeNewPatterns), false);
    assert.equal(Object.isFrozen(input.recoveryBrake), false);
    if (input.resumeInputs) {
      assert.equal(Object.hasOwn(input, 'profile'), false);
      assert.equal(Object.isFrozen(input.resumeInputs.profile), false);
      assert.deepEqual(snapshot.profile, input.resumeInputs.profile);
    }
    assert.deepEqual(snapshot.files.map(({ name }) => name), names);
    assert.deepEqual(snapshot.files.filter(({ atomicBytes }) => atomicBytes).map(({ name }) => name),
      name === 'arbiter' ? ['arbiter-input.json'] : []);
    if (name === 'review') {
      const { label, diffCommand, files } = input.reviewScope;
      const scopeText = snapshot.files.find((file) => file.name === 'scope.txt').bytes.toString('utf8');
      const taskMarkdown = snapshot.files.find((file) => file.name === 'task.md').bytes.toString('utf8');
      assert.equal(scopeText, [label, diffCommand, ...files, ''].join('\n'));
      assert.match(taskMarkdown, /Submodules \(internal changes unmeasured\):\n[^\n]+\n- modules\/child\n/);
    }

    const legacy = makeTempTree('launch-snapshot-legacy-');
    const payload = buildLaunchPayload(input);
    writeLegacyArtifacts(legacy, input, payload);
    for (const file of snapshot.files) {
      const target = path.join(legacy, file.name);
      const expected = fs.readFileSync(target);
      const bytes = file.bytes;
      assert.ok(Buffer.isBuffer(bytes));
      assert.deepEqual(bytes, expected);
      if (file.atomicBytes) {
        writeRunBytesAtomic(target, bytes);
        assert.deepEqual(fs.readFileSync(target), expected);
      }
      bytes.fill(0);
      assert.deepEqual(file.bytes, expected);
    }

    assert.deepEqual(snapshot.codexArgv, payload.codexArgv);
    assert.deepEqual(snapshot.profile, payload.profile);
    assert.deepEqual(snapshot.resumedWorker, payload.resumedWorker);
    const launcherPid = 1234;
    const legacyFields = legacyOrderFields(input, payload, launcherPid);
    const { launcherPid: legacyPid, ...fieldsWithoutPid } = legacyFields;
    assert.deepEqual(snapshot.workerOrder, fieldsWithoutPid);
    assert.deepEqual(Object.keys(snapshot.workerOrder), Object.keys(fieldsWithoutPid));
    writeWorkerOrder(legacy, legacyFields);
    const legacyOrder = fs.readFileSync(path.join(legacy, 'worker.json'));
    writeWorkerOrder(legacy, { ...snapshot.workerOrder, launcherPid: legacyPid });
    assert.deepEqual(fs.readFileSync(path.join(legacy, 'worker.json')), legacyOrder);
  });
}

test('OW-074 D3 requires a profile for a fresh snapshot', () => {
  const { profile, ...input } = fixture('missing-profile', 'codex-scout', { opts: { questions: [] } });
  assert.throws(() => buildLaunchSnapshot(input), { name: 'TypeError', message: /requires a resolved profile/ });
});

test('fresh snapshot uses the supplied profile for argv and worker order', () => {
  const input = fixture('pinned-model', 'codex-scout', {
    opts: { questions: [], models: { scout: { model: 'pinned-model' } } },
  });
  input.opts.models = { scout: { model: 'other-model' } };
  const { codexArgv, profile, workerOrder } = buildLaunchSnapshot(input);
  assert.equal(codexArgv.filter((arg) => arg === '-m').length, 1);
  assert.equal(codexArgv[codexArgv.indexOf('-m') + 1], 'pinned-model');
  assert.deepEqual(profile, input.profile);
  assert.equal(workerOrder.profile, profile);
  assert.equal(workerOrder.args, codexArgv);
});

test('a fresh scout snapshot has the same task bytes without launcher initialization', () => {
  const input = fixture('child-scout', 'codex-scout', {
    opts: { questions: ['Where is it stored?'] },
    isolationFlags: ['--ignore-rules'],
  });
  const expected = buildLaunchSnapshot(input).files.find(({ name }) => name === 'task.md').bytes;
  assert.ok(expected.includes(Buffer.from(input.conventions, 'utf8')));
  const inputFile = path.join(makeTempTree('launch-snapshot-child-'), 'input.json');
  fs.writeFileSync(inputFile, jsonText(input), 'utf8');

  // Plan_85 A2c0b: the hook process has no call to loadRunEnv before assembling the same bytes.
  const snapshotModule = new URL('../../src/home/lib/runner/launch-snapshot.mjs', import.meta.url);
  const script = `
    import { readFileSync } from 'node:fs';
    const { buildLaunchSnapshot } = await import(process.argv[1]);
    const input = JSON.parse(readFileSync(process.argv[2], 'utf8'));
    const task = buildLaunchSnapshot(input).files.find(({ name }) => name === 'task.md');
    process.stdout.write(task.bytes);
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script, snapshotModule.href, inputFile]);
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr.toString('utf8'));
  assert.deepEqual(child.stdout, expected);
});

test('cmd.exe transport validation follows the supplied platform', () => {
  const input = fixture('bad-%path', 'codex-scout', { opts: { questions: ['Where is it stored?'] } });
  const windows = buildLaunchSnapshot({ ...input, platform: 'win32' });
  assert.equal(windows.unsafeArgument, path.join(input.runDir, 'schema.json'));
  assert.equal(buildLaunchSnapshot({ ...input, platform: 'linux' }).unsafeArgument, undefined);
});

test('snapshot assembly directly imports no filesystem and reads no launcher globals', () => {
  const source = fs.readFileSync(new URL('../../src/home/lib/runner/launch-snapshot.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /['"](?:node:)?fs(?:\/promises)?['"]|\b(?:RUN_ENV|CLEAN_ENV|RECOVERY_BRAKE|process)\b/);
});
