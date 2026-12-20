/** Guards each role's argument contract and records requested tier provenance (Plan_56). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { codexArgs, resumeArgs, runProfile, sandboxModeFor } from '../../src/home/lib/runner/codex-args.mjs';
import { CLEAN_ENV, loadRunEnv } from '../../src/home/lib/runner/run-env.mjs';
import { runSandboxArgs } from '../../src/home/lib/runner/sandbox-flags.mjs';

loadRunEnv();

test('OW-097 D1 gives arbiter probes read-only access', () => {
  assert.equal(sandboxModeFor('codex-arbiter'), 'read-only');
});

test('sandboxModeFor rejects unknown agents', () => {
  assert.throws(() => sandboxModeFor('codex-unknown'), /unknown agent for sandbox mode/);
});

for (const isGitRepo of [true, false]) {
  test(`OW-097 D1 builds isolated arbiter arguments with isGitRepo=${isGitRepo}`, () => {
    const opts = { agent: 'codex-arbiter', repo: '/repo', effort: 'high', models: {} };
    const args = codexArgs(opts, '/run', isGitRepo, runProfile(opts));
    assert.deepEqual(args, [
      'exec', '--json', ...CLEAN_ENV, '--ignore-user-config',
      '-c', 'model_reasoning_effort=high',
      '-c', 'agents.enabled=false', ...runSandboxArgs(),
      '--sandbox', 'read-only', ...(isGitRepo ? [] : ['--skip-git-repo-check']),
      '-C', '/repo', '--output-schema', path.join('/run', 'schema.json'),
      '-o', path.join('/run', 'result.json'), '-',
    ]);
  });
}

for (const role of ['scout', 'build', 'review', 'advisor']) {
  const agent = `codex-${role}`;

  test(`${agent} reports the configured tier alongside model and effort provenance`, () => {
    const configured = { model: randomUUID(), effort: 'high', speed: randomUUID() };
    const models = { [role]: configured };
    assert.deepEqual(runProfile({ agent, models }), {
      model: configured.model, model_source: 'config',
      effort: configured.effort, effort_source: 'config',
      speed: configured.speed, speed_source: 'config',
    });
    const requested = runProfile({ agent, models, effort: 'low', speed: randomUUID() });
    assert.equal(requested.effort, 'low');
    assert.equal(requested.effort_source, 'request');
    assert.equal(requested.speed, configured.speed);
    assert.equal(requested.speed_source, 'config', 'only the configured profile supplies a tier');
  });

  test(`${agent} passes no service_tier override when its tier is not pinned`, () => {
    const otherRole = role === 'build' ? 'scout' : 'build';
    for (const profile of [undefined, { model: randomUUID(), effort: 'high' }]) {
      const opts = { agent, repo: '/repo', models: {
        [role]: profile, [otherRole]: { speed: randomUUID() },
      } };
      const resolved = runProfile(opts);
      assert.equal(resolved.speed, '');
      assert.equal(resolved.speed_source, 'codex default');
      assert.equal(codexArgs(opts, '/run', true, resolved).some((arg) => arg.includes('service_tier')), false);
    }
  });

  test(`${agent} requests exactly the pinned identifier beside its reasoning effort`, () => {
    const speed = randomUUID();
    const models = { [role]: { speed, effort: 'high' } };
    const opts = { agent, repo: '/repo', models };
    const args = codexArgs(opts, '/run', true, runProfile(opts));
    assert.deepEqual(args.filter((arg) => arg.startsWith('service_tier=')), [`service_tier=${speed}`]);
    const effortIndex = args.indexOf('model_reasoning_effort=high');
    assert.deepEqual(args.slice(effortIndex - 1, effortIndex + 3),
      ['-c', 'model_reasoning_effort=high', '-c', `service_tier=${speed}`]);
    assert.equal(args.includes('--ignore-user-config'), role !== 'build');
    assert.equal(args[args.indexOf('--sandbox') + 1], role === 'build' ? 'workspace-write' : 'read-only');
  });
}

test('fresh argv uses the supplied profile for model, effort, and speed', () => {
  const opts = {
    agent: 'codex-scout', repo: '/repo',
    models: { scout: { model: 'configured-model', effort: 'low', speed: 'configured-tier' } },
  };
  const profile = runProfile({
    ...opts,
    models: { scout: { model: 'launch-model', effort: 'high', speed: 'launch-tier' } },
  });
  const args = codexArgs(opts, '/run', true, profile);
  const modelIndex = args.indexOf('-m');
  assert.ok(modelIndex >= 0);
  assert.equal(args.filter((arg) => arg === '-m').length, 1);
  assert.equal(args[modelIndex + 1], profile.model);
  assert.deepEqual(args.filter((arg) => arg.startsWith('model_reasoning_effort=')), [
    `model_reasoning_effort=${profile.effort}`,
  ]);
  assert.deepEqual(args.filter((arg) => arg.startsWith('service_tier=')), [
    `service_tier=${profile.speed}`,
  ]);
});

test('OW-074 D3 requires a resolved profile with non-empty effort for fresh argv', () => {
  const opts = { agent: 'codex-scout', repo: '/repo', models: {} };
  for (const profile of [undefined, null, 'high', Object.assign([], { effort: 'high' }),
    {}, { effort: 1 }, { effort: '' }, { effort: ' ' }]) {
    assert.throws(() => codexArgs(opts, '/run', true, profile), {
      name: 'TypeError', message: /fresh launch requires a resolved profile/i,
    });
  }
});

const familyOpts = { agent: 'codex-scout', repo: '/repo', models: { scout: { family: 'sol' } } };
const familyResolution = { family: 'sol', slug: 'gpt-1-sol' };
const resumeOpts = { agent: 'codex-scout', threadId: randomUUID(), runDir: '/run', isolationFlags: [] };

const pins = [
  '-c', 'model_provider=openai', '-c', 'forced_login_method=chatgpt',
  '-c', 'forced_chatgpt_workspace_id=12345678-1234-1234-1234-123456789abc',
];
const freshOptions = { repo: '/repo', effort: 'high', models: {} };
const frozenOptions = { ...resumeOpts, profile: { effort: 'high' }, isolationFlags: ['--ignore-rules'] };
const freshArgv = (agent, isGitRepo) => (options) => {
  const opts = { ...freshOptions, agent, ...options };
  return codexArgs(opts, '/run', isGitRepo, runProfile(opts));
};
const argvShapes = {
  scout: freshArgv('codex-scout', true),
  build: freshArgv('codex-build', false),
  review: freshArgv('codex-review', true),
  resume: (options) => resumeArgs({ ...frozenOptions, ...options }),
};

const expectedArgv = {
  scout: [
    'exec', '--json', ...CLEAN_ENV, '--ignore-user-config', '-c', 'model_reasoning_effort=high',
    '-c', 'agents.enabled=false', ...runSandboxArgs(), '--sandbox', 'read-only', '--skip-git-repo-check',
    '-C', '/repo', '--output-schema', path.join('/run', 'schema.json'), '-o', path.join('/run', 'result.json'), '-',
  ],
  build: [
    'exec', '--json', ...CLEAN_ENV, '-c', 'model_reasoning_effort=high',
    '-c', 'agents.enabled=false', ...runSandboxArgs(), '--sandbox', 'workspace-write', '-C', '/repo',
    '--skip-git-repo-check', '--output-schema', path.join('/run', 'schema.json'),
    '-o', path.join('/run', 'result.json'), '-',
  ],
  review: [
    'exec', '--json', ...CLEAN_ENV, '--ignore-user-config', '-c', 'model_reasoning_effort=high',
    '-c', 'agents.enabled=false', ...runSandboxArgs(), '--sandbox', 'read-only', '-C', '/repo',
    '--output-schema', path.join('/run', 'schema.json'), '-o', path.join('/run', 'review.json'), '-',
  ],
  resume: [
    'exec', 'resume', frozenOptions.threadId, '--json', '--ignore-rules', '--ignore-user-config',
    '-c', 'model_reasoning_effort=high', '-c', 'agents.enabled=false', ...runSandboxArgs(),
    '-c', 'sandbox_mode=read-only', '--skip-git-repo-check', '--output-schema', path.join('/run', 'schema.json'),
    '-o', path.join('/run', 'result.json'), '-',
  ],
};

test('fresh argv uses explicit isolation flags in place of CLEAN_ENV', () => {
  const isolationFlags = ['-c', 'approval_policy=never'];
  for (const [role, isGitRepo] of [['scout', true], ['build', false], ['review', true]]) {
    const opts = { ...freshOptions, agent: `codex-${role}` };
    const legacy = expectedArgv[role];
    assert.deepEqual(codexArgs(opts, '/run', isGitRepo, runProfile(opts), isolationFlags), [
      ...legacy.slice(0, 2), ...isolationFlags, ...legacy.slice(2 + CLEAN_ENV.length),
    ]);
  }
});

for (const [shape, argv] of Object.entries(argvShapes)) {
  test(`${shape} keeps its legacy argv and inserts only one pin block after the no-subagents flags`, () => {
    const expected = expectedArgv[shape];
    assert.deepEqual(argv(), expected);
    const pinIndex = expected.indexOf('agents.enabled=false') + 1;
    assert.deepEqual(argv({ recipientPins: pins }), [
      ...expected.slice(0, pinIndex), ...pins, ...expected.slice(pinIndex),
    ]);
  });
}

test('fresh and resume argv reject malformed recipientPins arrays', () => {
  for (const argv of [argvShapes.scout, argvShapes.resume]) {
    for (const recipientPins of [null, '-c', [1], [''], Array(1)]) {
      assert.throws(() => argv({ recipientPins }), TypeError);
    }
  }
});

test('an empty MCP override preserves build argv byte for byte and only builds use a supplied override', () => {
  assert.deepEqual(argvShapes.build({ mcpArgs: [] }), expectedArgv.build);
  const mcpArgs = ['-c', "mcp_servers={'ui.tools'={enabled=false}}"];
  const index = expectedArgv.build.indexOf('agents.enabled=false') + 1;
  assert.deepEqual(argvShapes.build({ mcpArgs }), [
    ...expectedArgv.build.slice(0, index), ...mcpArgs, ...expectedArgv.build.slice(index),
  ]);
  for (const shape of ['scout', 'review', 'resume']) {
    assert.deepEqual(argvShapes[shape]({ mcpArgs }), expectedArgv[shape]);
  }
});

// OW-094 D1: either builder would return argv without -m if it let an unresolved family through.
for (const [kind, buildArgs] of [
  ['fresh', (opts) => codexArgs(opts, '/run', true, runProfile(opts))],
  ['resume', (opts) => resumeArgs({ ...resumeOpts, profile: runProfile(opts) })],
]) {
  test(`${kind} argv refuses an unresolved family before Codex can choose its default`, () => {
    assert.throws(() => buildArgs(familyOpts), /scout.*family sol.*must be resolved at launch \(OW-094\)/);
  });

  test(`${kind} argv passes the resolved family slug explicitly`, () => {
    const args = buildArgs({ ...familyOpts, familyResolution });
    const modelIndex = args.indexOf('-m');
    assert.ok(modelIndex >= 0);
    assert.equal(args[modelIndex + 1], familyResolution.slug);
  });
}
