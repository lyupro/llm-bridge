/** Exercises the Plan_84 D6 Claude harness without starting Claude Code or an installed bridge. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { spawnCaptured } from '../../src/home/lib/runner/codex-cmd.mjs';
import { main } from '../../scripts/release-check/host-tool-claude.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const harness = fileURLToPath(new URL('../../scripts/release-check/host-tool-claude.mjs', import.meta.url));
const claude = fileURLToPath(new URL('./fixtures/host-tool-claude-harness/claude.mjs', import.meta.url));
const cli = fileURLToPath(new URL('./fixtures/host-tool-claude/stub-cli.mjs', import.meta.url));
const plugin = fileURLToPath(new URL('../../scripts/release-check/host-tool-claude', import.meta.url));
const model = 'offline-test-model';
const tool = 'mcp__plugin_llm-bridge-probe_bridge__run';
const args = ['--model', model, '--cli', 'stub', '--claude-executable', claude];
const probeRevision = '1234567890abcdef1234567890abcdef12345678';
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const readLines = (file) => readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));

function setup(overrides = {}, gitStatus = () => ({ status: 0, stdout: '' })) {
  const tmpRoot = makeTempTree('claude-harness-');
  const recordsDir = path.join(tmpRoot, 'records');
  const argvFile = path.join(tmpRoot, 'argv.jsonl');
  const home = path.join(tmpRoot, 'operator');
  const config = path.join(home, 'active-claude');
  const realSettings = path.join(config, 'settings.json');
  const realSettingsText = '{ "permissions": { "deny": ["Bash"] } }\n';
  mkdirSync(config, { recursive: true });
  writeFileSync(realSettings, realSettingsText, 'utf8');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:HOME|USERPROFILE|CLAUDE_CONFIG_DIR)$/i.test(key)));
  Object.assign(env, {
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config,
    LLM_BRIDGE_HOME: path.join(home, 'bridge'), CODEX_HOME: path.join(home, '.codex'),
    HOST_TOOL_PROBE_CLI: path.join(home, 'must-not-run.mjs'), HOST_TOOL_STUB_EXIT_CODE: '99',
    HOST_TOOL_PROBE_DENY_WITNESS: path.join(home, 'must-not-write.jsonl'),
    CLAUDE_HARNESS_ARGV: argvFile, CLAUDE_HARNESS_REAL_SETTINGS: realSettings,
    ...overrides,
  });
  const errors = [];
  const output = [];
  const observed = [];
  const spawn = (executable, argv, options) => {
    observed.push({ executable, argv });
    assert.equal(executable, claude);
    return spawnCaptured(process.execPath, [claude, ...argv], options);
  };
  const gitCalls = [];
  const spawnGit = (executable, argv, options) => {
    gitCalls.push(argv);
    assert.equal(executable, 'git');
    assert.equal(options.shell, false);
    assert.equal(path.resolve(options.cwd), path.resolve(path.dirname(harness), '../..'));
    if (argv[0] === 'rev-parse') {
      assert.deepEqual(argv, ['rev-parse', 'HEAD']);
      return { status: 0, stdout: `${probeRevision}\n` };
    }
    assert.deepEqual(argv.slice(0, 3), ['--no-optional-locks', 'status', '--porcelain=v1']);
    return gitStatus(argv);
  };
  const deps = { tmpRoot, recordsDir, env, spawn, spawnGit,
    stderr: (line) => errors.push(line), stdout: (line) => output.push(line) };
  const run = () => main(args, deps);
  const recordFiles = () => readdirSync(recordsDir).map((file) => path.join(recordsDir, file));
  const record = () => readJson(recordFiles()[0]);
  const sessions = () => readLines(argvFile).filter(({ argv }) => argv[0] === '-p');
  const observation = (caseId) => {
    const session = sessions().find((entry) => entry.caseId === caseId);
    return readJson(path.join(path.dirname(session.capture), 'observation.json'));
  };
  return { tmpRoot, realSettings, realSettingsText, argvFile, recordsDir, env, run, errors, output, observed, gitCalls, deps,
    recordFiles, record, sessions, observation };
}

test('invalid arguments exit 2 before creating any probe or preflight', async () => {
  const fixture = setup();
  for (const invalid of [[], ['--cli', 'stub'], ['--model', model], ['--model', model, '--cli', 'other'],
    [...args, '--unknown', 'x'], [...args, '--model', model], [...args.slice(0, -1)],
    ['--model', '', '--cli', 'stub'], ['--model', '--cli', 'stub']]) {
    assert.equal(await main(invalid, fixture.deps), 2);
    assert.match(fixture.errors.at(-1), /^Usage:/);
  }
  assert.deepEqual(fixture.gitCalls, []);
  assert.deepEqual(fixture.observed, []);
  assert.equal(existsSync(fixture.argvFile), false);
  assert.equal(existsSync(fixture.recordsDir), false);
  const command = spawnSync(process.execPath, [harness, '--bogus'], { env: fixture.env, encoding: 'utf8', windowsHide: true });
  assert.equal(command.status, 2);
  assert.match(command.stderr, /^Usage:/);
});

for (const [label, statusLine] of [['staged', 'M '], ['unstaged', ' M']]) {
  test(`refuses ${label} tracked changes before starting Claude`, async () => {
    const fixture = setup({}, () => ({ status: 0, stdout: `${statusLine} tracked.txt\n` }));
    assert.equal(await fixture.run(), 2);
    assert.deepEqual(fixture.errors, [
      'Claude host-tool probe: Tracked files have uncommitted changes. Commit or revert them before running the probe.',
    ]);
    assert.deepEqual(fixture.observed, []);
    assert.equal(existsSync(fixture.recordsDir), false);
  });
}

test('allows an untracked attempt file and runs all three Claude sessions', async () => {
  const fixture = setup({}, (argv) => ({
    status: 0, stdout: argv.includes('--untracked-files=no') ? '' : '?? attempt.json\n',
  }));
  assert.equal(await fixture.run(), 2, fixture.errors.join('\n'));
  assert.deepEqual(fixture.errors, []);
  assert.deepEqual(fixture.sessions().map(({ caseId }) => caseId), ['V', 'R1', 'R2']);
  assert.equal(fixture.record().probe_revision, probeRevision);
});

test('refuses to start Claude when git status fails', async () => {
  const fixture = setup({}, () => ({ status: 128, stdout: '', stderr: 'fatal: cannot read the index\n' }));
  assert.equal(await fixture.run(), 2);
  assert.deepEqual(fixture.errors, [
    'Claude host-tool probe: Cannot verify that tracked files are clean: fatal: cannot read the index',
  ]);
  assert.deepEqual(fixture.observed, []);
  assert.equal(existsSync(fixture.recordsDir), false);
});

test('uses the exact Claude argv in three isolated sessions and verifies V and both refusals on a clean tree', async () => {
  const fixture = setup();
  assert.equal(await fixture.run(), 2, fixture.errors.join('\n'));
  assert.deepEqual(fixture.errors, []);
  const calls = readLines(fixture.argvFile);
  assert.deepEqual(calls.map(({ caseId }) => caseId), ['V', 'V', 'R1', 'R2']);
  assert.deepEqual(calls[0].argv, ['--version']);
  assert.ok(calls.every(({ config }) => config === fixture.env.CLAUDE_CONFIG_DIR));
  const sessions = fixture.sessions();
  assert.equal(new Set(sessions.map(({ cwd }) => cwd)).size, 3);
  for (const session of sessions) {
    const { argv, caseId, cwd, runs, capture, settings, configEntries, projectHasSettings, denyWitness, stub, runFolders } = session;
    const caseDir = path.dirname(capture);
    const settingsFile = path.join(caseDir, 'settings.json');
    const order = path.join(cwd, 'probe order.md');
    // D2 uses only the disposable project's settings source, with the D6 deny hook supplied explicitly for R2.
    assert.deepEqual(argv, ['-p', '--verbose', '--output-format', 'stream-json', '--plugin-dir', plugin,
      '--model', model, '--setting-sources', 'project', ...(caseId === 'R2' ? ['--settings', settingsFile] : []),
      '--tools', '', '--allowedTools', tool, '--',
      `Call ${tool} exactly once with role codex-scout, then stop. The exact task_file is ${order}`]);
    assert.deepEqual(configEntries, ['settings.json']);
    assert.equal(projectHasSettings, false);
    assert.equal(path.dirname(runs), path.dirname(cwd));
    assert.ok(path.dirname(cwd).startsWith(`${fixture.tmpRoot}${path.sep}`));
    assert.deepEqual(runFolders, []);
    assert.equal(stub, cli);
    assert.equal(existsSync(path.dirname(cwd)), false);
    assert.ok(readLines(path.join(caseDir, 'stream.jsonl')).length > 0);
    const observation = fixture.observation(caseId);
    assert.deepEqual(observation.runFoldersBefore, []);
    assert.deepEqual(observation.runFoldersAfter, []);
    assert.equal(observation.runsRootUnchanged, true);
    assert.equal(observation.launchAttempts, caseId === 'V' ? 1 : 0);
    assert.equal(observation.handlerEntries, caseId === 'R2' ? 0 : 1);
    if (caseId === 'R2') {
      assert.equal(settings.hooks.PreToolUse[0].matcher, tool);
      assert.deepEqual(readJson(settingsFile), settings);
      assert.equal(denyWitness, path.join(caseDir, 'deny.jsonl'));
      assert.deepEqual(readLines(denyWitness), [{ tool_name: tool, tool_use_id: 'tool-use-R2' }]);
    } else {
      assert.equal(settings, null);
      assert.equal(existsSync(settingsFile), false);
      assert.equal(denyWitness, null);
    }
  }
  assert.deepEqual(readdirSync(fixture.env.CLAUDE_CONFIG_DIR), ['settings.json']);
  assert.equal(readFileSync(fixture.realSettings, 'utf8'), fixture.realSettingsText);
  assert.equal(existsSync(fixture.env.HOST_TOOL_PROBE_DENY_WITNESS), false);
  assert.equal(fixture.record().host_version, '2.1.42');
  assert.equal(fixture.record().probe_revision, probeRevision);
  assert.deepEqual(fixture.record().verdicts, {
    V: { outcome: 'verified', reason: 'verbatim-match' },
    R: { outcome: 'verified', reason: 'refusal-returned' },
    A: { outcome: 'skipped', reason: 'observation-skipped' },
  });
});

test('leaves CLAUDE_CONFIG_DIR unset and ignores normal rewrites of .claude.json', async () => {
  const fixture = setup({ CLAUDE_HARNESS_REWRITE_CLAUDE_JSON: 'R2' });
  delete fixture.env.CLAUDE_CONFIG_DIR;
  const claudeState = path.join(fixture.env.HOME, '.claude.json');
  // Claude Code windows rewrite this state during normal use, so it cannot be part of the D2 sentinel.
  writeFileSync(claudeState, '{"previous":true}', 'utf8');
  assert.equal(await fixture.run(), 2, fixture.errors.join('\n'));
  assert.deepEqual(fixture.errors, []);
  const calls = readLines(fixture.argvFile);
  assert.equal(calls.length, 4);
  for (const { config, configEntries } of calls) {
    assert.equal(config, null);
    assert.deepEqual(configEntries, []);
  }
  assert.equal(existsSync(path.join(fixture.env.HOME, '.claude', 'settings.json')), false);
  assert.equal(readFileSync(claudeState, 'utf8'), '{}');
  assert.equal(fixture.record().verdicts.R.outcome, 'verified');
});

test('V fails on a one-byte difference from independently captured stdout', async () => {
  const fixture = setup({ CLAUDE_HARNESS_BYTE_DIFF: '1' });
  assert.equal(await fixture.run(), 1, fixture.errors.join('\n'));
  assert.deepEqual(fixture.record().verdicts.V, { outcome: 'failed', reason: 'verbatim-mismatch' });
  assert.equal(fixture.record().verdicts.R.outcome, 'verified');
});

test('installed mode uses the PATH bridge version and keeps the isolated project until its worker exits', async () => {
  const fixture = setup({ CLAUDE_HARNESS_INSTALLED_TEST_STUB: cli });
  const name = process.platform === 'win32' ? 'llm-bridge.EXE' : 'llm-bridge';
  const bridge = path.join(fixture.tmpRoot, name);
  writeFileSync(bridge, '', 'utf8');
  const pathKey = Object.keys(fixture.env).find((key) => key.toLowerCase() === 'path');
  fixture.env[pathKey] = `${fixture.tmpRoot}${path.delimiter}${fixture.env[pathKey]}`;
  const spawn = fixture.deps.spawn;
  let versionChecks = 0;
  fixture.deps.spawn = (executable, argv, options) => {
    if (executable === bridge) {
      versionChecks += 1;
      assert.deepEqual(argv, ['--version']);
      assert.equal(options.env.HOST_TOOL_PROBE_CLI, undefined);
      assert.equal(path.dirname(options.env.LLM_BRIDGE_RUNS_ROOT), path.dirname(options.cwd));
      return { status: 0, stdout: '0.1.23\n' };
    }
    return spawn(executable, argv, options);
  };
  assert.equal(await main(['--model', model, '--cli', 'installed', '--claude-executable', claude], fixture.deps), 2);
  assert.deepEqual(fixture.errors, []);
  assert.equal(versionChecks, 1);
  assert.equal(fixture.record().bridge_version, '0.1.23');
  assert.equal(fixture.record().verdicts.V.outcome, 'verified');
  const sessions = fixture.sessions();
  assert.ok(sessions.every(({ stub, cwd }) => stub === undefined && !existsSync(path.dirname(cwd))));
  assert.equal(readFileSync(path.join(sessions[0].capture, 'worker-finished.txt'), 'utf8'), 'true');
});

for (const caseId of ['R1', 'R2']) {
  test(`${caseId} fails on one observed launch even when run folders are unchanged`, async () => {
    const fixture = setup({ CLAUDE_HARNESS_LAUNCH: caseId });
    assert.equal(await fixture.run(), 1, fixture.errors.join('\n'));
    assert.deepEqual(fixture.record().verdicts.R, { outcome: 'failed', reason: 'side-effect-observed' });
    assert.equal(fixture.observation(caseId).launchAttempts, 1);
    assert.equal(fixture.observation(caseId).runsRootUnchanged, true);
  });
}

test('R fails on a new run folder or a root file without a launch', async () => {
  const fixture = setup({ CLAUDE_HARNESS_RUN_FOLDER: 'R1', CLAUDE_HARNESS_RUN_FILE: 'R2' });
  assert.equal(await fixture.run(), 1, fixture.errors.join('\n'));
  assert.deepEqual(fixture.record().verdicts.R, { outcome: 'failed', reason: 'side-effect-observed' });
  assert.deepEqual(fixture.observation('R1').runFoldersAfter, ['unexpected']);
  assert.deepEqual(fixture.observation('R2').runFoldersAfter, []);
  assert.equal(fixture.observation('R2').runsRootUnchanged, false);
});

test('R2 fails if the fixture handler was entered despite the deny', async () => {
  const fixture = setup({ CLAUDE_HARNESS_ENTRY: 'R2' });
  assert.equal(await fixture.run(), 1, fixture.errors.join('\n'));
  assert.deepEqual(fixture.record().verdicts.R, { outcome: 'failed', reason: 'side-effect-observed' });
  assert.equal(fixture.observation('R2').launchAttempts, 0);
});

test('R2 is inconclusive with a witness for another call or a missing launch log', async () => {
  for (const overrides of [{ CLAUDE_HARNESS_BAD_WITNESS: '1' }, { CLAUDE_HARNESS_MISSING_LOG: 'R2' }]) {
    const fixture = setup(overrides);
    assert.equal(await fixture.run(), 2, fixture.errors.join('\n'));
    assert.deepEqual(fixture.record().verdicts.R, { outcome: 'inconclusive', reason: 'missing-side-effect-evidence' });
  }
});

test('a later session version mismatch invalidates all three observations', async () => {
  const fixture = setup({ CLAUDE_HARNESS_MISMATCH: 'R2' });
  assert.equal(await fixture.run(), 2, fixture.errors.join('\n'));
  for (const verdict of Object.values(fixture.record().verdicts)) {
    assert.deepEqual(verdict, { outcome: 'inconclusive', reason: 'host-version-mismatch' });
  }
});

test('create-once records keep the first attempt on a collision', async () => {
  const fixture = setup();
  fixture.deps.attemptId = 'c65aaa4a-9892-4238-ab0b-916848435efb';
  assert.equal(await fixture.run(), 2, fixture.errors.join('\n'));
  assert.deepEqual(fixture.errors, []);
  const [file] = fixture.recordFiles();
  const first = readFileSync(file);
  fixture.env.CLAUDE_HARNESS_BYTE_DIFF = '1';
  assert.equal(await fixture.run(), 2);
  assert.match(fixture.errors.at(-1), /EEXIST/);
  assert.deepEqual(fixture.recordFiles(), [file]);
  assert.deepEqual(readFileSync(file), first);
  assert.equal(fixture.sessions().length, 6);
});

test('a changed real settings sentinel blocks the record and still removes the role tree', async () => {
  const fixture = setup({ CLAUDE_HARNESS_CHANGE_SETTINGS: 'V' });
  assert.equal(await fixture.run(), 2);
  assert.match(fixture.errors.at(-1), /Real state changed: .*settings\.json/);
  assert.equal(existsSync(fixture.recordsDir), false);
  const [session] = fixture.sessions();
  assert.equal(existsSync(path.dirname(session.cwd)), false);
});

test('the deny hook leaves other tools untouched', () => {
  const script = path.join(plugin, 'deny-hook.mjs');
  const fixture = setup();
  const witness = path.join(fixture.tmpRoot, 'unused-witness.jsonl');
  const result = spawnSync(process.execPath, [script], {
    env: { ...fixture.env, HOST_TOOL_PROBE_DENY_WITNESS: witness },
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'other' }),
    encoding: 'utf8', windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(existsSync(witness), false);
});
