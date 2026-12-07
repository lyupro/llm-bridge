/** Exercises the Plan_84 D9 qualification without starting a real OpenCode executable. */
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { REHEARSAL_ENV_KEYS, rehearsalEnv } from '../../scripts/release-check/host-tool-opencode-env.mjs';
import { qualifyOpenCode } from '../../scripts/release-check/host-tool-opencode-qualify.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const stub = fileURLToPath(new URL('./fixtures/host-tool-opencode/fake-opencode.mjs', import.meta.url));
const sentinel = 'PLAN84-FOREIGN-INSTRUCTION-SENTINEL';
const operatorClaudeHome = path.join(os.homedir(), '.claude').replaceAll('\\', '/');
const inheritedKeys = [
  'PATH', 'PATHEXT', 'SystemRoot', 'windir', 'ComSpec', 'TEMP', 'TMP', 'USERPROFILE',
  'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE', 'OS',
];
const discarded = {
  ANTHROPIC_API_KEY: 'never-forward',
  OPENAI_API_KEY: 'never-forward',
  OPENCODE_CONFIG_DIR: 'real-config',
  OPENCODE_CONFIG_CONTENT: 'real-content',
  OPENCODE_CONFIG: 'real-config.json',
  OPENCODE_DISABLE_MODELS_FETCH: '0',
  OPENCODE_DISABLE_CLAUDE_CODE: '0',
  OPENCODE_DISABLE_PROJECT_CONFIG: '0',
  OPENCODE_TEST_HOME: 'real-home',
  XDG_DATA_HOME: 'real-data',
  OTEL_EXPORTER_OTLP_ENDPOINT: 'real-telemetry',
  OTEL_SDK_DISABLED: 'false',
  HTTPS_PROXY: 'real-proxy',
  OPENAI_BASE_URL: 'real-endpoint',
  HOST_TOOL_STUB_RELEASE: 'real-release',
  HOST_TOOL_PROBE_CLI: 'real-cli',
};

function fake(overrides = {}) {
  const tree = makeTempTree('host-tool-opencode-');
  return qualifyOpenCode({
    baseEnv: { ...process.env, ...discarded },
    test: { stub, tree, version: '2.4.5', ...overrides },
  });
}

test('builds the exact isolated child environment without mutating its input', () => {
  const root = makeTempTree('host-tool-opencode-env-');
  const roots = {
    configHome: path.join(root, 'config'), dataHome: path.join(root, 'data'),
    cacheHome: path.join(root, 'cache'), stateHome: path.join(root, 'state'),
    configPath: path.join(root, 'opencode.json'), captureDir: path.join(root, 'capture'),
    stubCli: path.join(root, 'stub.mjs'), home: path.join(root, 'home'),
  };
  const inherited = Object.fromEntries(inheritedKeys.map((key) => [key, `value-for-${key}`]));
  const base = Object.freeze({ ...discarded, ...Object.fromEntries(
    Object.entries(inherited).map(([key, value]) => [key.toLowerCase(), value]),
  ) });
  const expected = {
    ...inherited,
    XDG_CONFIG_HOME: roots.configHome,
    XDG_DATA_HOME: roots.dataHome,
    XDG_CACHE_HOME: roots.cacheHome,
    XDG_STATE_HOME: roots.stateHome,
    OPENCODE_CONFIG: roots.configPath,
    OPENCODE_TEST_HOME: roots.home,
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_FREE_MODELS: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OTEL_SDK_DISABLED: 'true',
    HOST_TOOL_PROBE_CAPTURE_DIR: roots.captureDir,
    HOST_TOOL_PROBE_CLI: roots.stubCli,
    HOST_TOOL_PROBE_NODE: process.execPath,
  };
  const env = rehearsalEnv(base, roots);
  assert.deepEqual(env, expected);
  assert.deepEqual([...REHEARSAL_ENV_KEYS].sort(), Object.keys(expected).sort());
  assert.ok(!Object.hasOwn(env, 'ANTHROPIC_API_KEY'));
  assert.ok(!Object.hasOwn(env, 'OPENCODE_CONFIG_DIR'));
  assert.throws(() => rehearsalEnv(base, { ...roots, dataHome: undefined }), /dataHome/);
  assert.throws(() => rehearsalEnv(base, { ...roots, home: undefined }), /home must be an absolute case path/);
  assert.throws(() => rehearsalEnv(base, { ...roots, home: 'relative-home' }), /home must be an absolute case path/);
});

test('refuses relative paths, missing files and directories', async () => {
  const tree = makeTempTree('host-tool-opencode-refuse-');
  await assert.rejects(qualifyOpenCode({ opencodeExecutable: 'opencode.exe' }), /absolute path/);
  await assert.rejects(qualifyOpenCode({ opencodeExecutable: path.join(tree, 'opencode.exe') }), /existing file/);
  await assert.rejects(qualifyOpenCode({ opencodeExecutable: tree }), /existing file/);
});

test('refuses 2.4.4 and a version line with trailing text before starting a turn', async () => {
  for (const version of ['2.4.4', '2.4.5 unexpected']) {
    const { root, verdict } = await fake({ version });
    assert.equal(verdict.versionOk, false);
    assert.equal(verdict.qualified, false);
    assert.equal(verdict.providerRequests, 0);
    assert.equal(verdict.titleRequests, 0);
    assert.match(verdict.error, /must report version 2\.4\.5/);
    assert.deepEqual(await readdir(path.join(root, 'project')), []);
    assert.equal(await readFile(path.join(root, 'capture', 'version.txt'), 'utf8'), `${version}\n`);
  }
});

test('qualifies the provider, plugin worker, stub and final answer with a title request first', async () => {
  const { root, verdict } = await fake({ version: 'opencode v2.4.5' });
  const capture = path.join(root, 'capture');
  assert.deepEqual(verdict, {
    sessionId: 'ses_plan84_fixture', projectWorktree: path.join(root, 'project'), toolResultExact: true,
    versionOk: true, providerRequests: 3, titleRequests: 1, toolOffered: true, stubLaunches: 1, toolCompleted: true,
    continuationSeen: true, finalText: true, mismatches: [], foreignInstructions: [], timedOut: false,
    quiet: true, qualified: true,
  }, await readFile(path.join(capture, verdict.versionOk ? 'stdout.jsonl.stderr.txt' : 'version.txt.stderr.txt'), 'utf8'));
  const order = path.join(root, 'project', 'probe order.md');
  assert.deepEqual(JSON.parse(await readFile(path.join(capture, 'stub-argv.jsonl'), 'utf8')),
    ['run', '--agent', 'codex-scout', '--task-file', order]);
  const processes = (await readFile(path.join(capture, 'pids.jsonl'), 'utf8')).trimEnd().split(/\r?\n/u)
    .map((line) => JSON.parse(line));
  // The plugin witnesses its host process since Plan_84 S4c3b3d.
  assert.deepEqual(processes.map(({ role }) => role).sort(), ['attempt', 'bridge', 'host']);
  assert.equal(new Set(processes.map(({ pid }) => pid)).size, 3);
  for (const { pid } of processes) {
    assert.ok(Number.isInteger(pid) && pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
  assert.match(await readFile(order, 'utf8'), /^order id: .+\n[\s\S]*\n## Questions\n- /u);
  const home = path.join(root, 'home');
  assert.deepEqual(await readdir(home), ['.claude']);
  assert.ok((await readFile(path.join(home, '.claude', 'CLAUDE.md'), 'utf8')).includes(sentinel));
  const skill = await readFile(path.join(home, '.claude', 'skills', 'plan84-sentinel', 'SKILL.md'), 'utf8');
  assert.ok(skill.includes(`description: ${sentinel}`));
});

for (const [phase, text, label] of [
  ['title', sentinel, 'sentinel'],
  ['continuation', operatorClaudeHome, 'operator-claude-home'],
  ['continuation', operatorClaudeHome.replaceAll('/', '\\').toUpperCase(), 'operator-claude-home'],
  ['tool-call', 'CLAUDE.md', 'claude-md'],
]) {
  test(`refuses ${label} in a ${phase} request (${text.includes('\\') ? 'backslash spelling' : 'literal text'})`, async () => {
    const { root, verdict } = await fake({ foreignInstruction: { phase, text } });
    assert.deepEqual(verdict, {
      sessionId: 'ses_plan84_fixture', projectWorktree: path.join(root, 'project'), toolResultExact: true,
      versionOk: true, providerRequests: 3, titleRequests: 1, toolOffered: true, stubLaunches: 1, toolCompleted: true,
      continuationSeen: true, finalText: true, mismatches: [], foreignInstructions: [label],
      timedOut: false, quiet: true, qualified: false,
    });
    const serialized = JSON.stringify(verdict).toLowerCase();
    for (const privateText of [sentinel, operatorClaudeHome, operatorClaudeHome.replaceAll('/', '\\'), 'CLAUDE.md']) {
      assert.ok(!serialized.includes(JSON.stringify(privateText).slice(1, -1).toLowerCase()));
    }
  });
}

test('qualifies a run without a title request', async () => {
  const { verdict } = await fake({ mode: 'no-title' });
  assert.equal(verdict.providerRequests, 2);
  assert.equal(verdict.titleRequests, 0);
  assert.equal(verdict.qualified, true);
});

test('refuses two title requests even when the tool call and continuation complete', async () => {
  const { root, verdict } = await fake({ mode: 'two-titles' });
  assert.deepEqual(verdict, {
    sessionId: 'ses_plan84_fixture', projectWorktree: path.join(root, 'project'), toolResultExact: true,
    versionOk: true, providerRequests: 4, titleRequests: 2, toolOffered: true, stubLaunches: 1, toolCompleted: true,
    continuationSeen: true, finalText: true, mismatches: [], foreignInstructions: [], timedOut: false,
    quiet: true, qualified: false,
  });
});

for (const [mode, mismatches] of [
  ['two-tool-calls', []], ['two-continuations', []], ['extra-mismatch', ['missing-tool']],
]) {
  test(`refuses ${mode} even when the tool call and continuation complete`, async () => {
    const { root, verdict } = await fake({ mode });
    assert.deepEqual(verdict, {
      sessionId: 'ses_plan84_fixture', projectWorktree: path.join(root, 'project'), toolResultExact: true,
      versionOk: true, providerRequests: 4, titleRequests: 1, toolOffered: true, stubLaunches: 1, toolCompleted: true,
      continuationSeen: true, finalText: true, mismatches, foreignInstructions: [], timedOut: false,
      quiet: true, qualified: false,
    });
  });
}

test('refuses a completed tool call when the fake omits the continuation', async () => {
  const { verdict } = await fake({ mode: 'no-continuation' });
  assert.equal(verdict.versionOk, true);
  assert.equal(verdict.providerRequests, 2);
  assert.equal(verdict.stubLaunches, 1);
  assert.equal(verdict.toolCompleted, true);
  assert.equal(verdict.continuationSeen, false);
  assert.equal(verdict.finalText, false);
  assert.equal(verdict.qualified, false);
});

test('refuses an empty continuation even when the provider supplies the final marker', async () => {
  const { verdict } = await fake({ mode: 'empty-continuation' });
  assert.equal(verdict.providerRequests, 3);
  assert.equal(verdict.toolCompleted, true);
  assert.equal(verdict.finalText, true);
  assert.equal(verdict.continuationSeen, false);
  assert.equal(verdict.qualified, false);
});

test('times out a hung run, stops its descendant and closes the provider', async () => {
  const { root, verdict } = await fake({ mode: 'hang', timeoutMs: 2_500 });
  assert.equal(verdict.versionOk, true);
  assert.equal(verdict.providerRequests, 2);
  assert.equal(verdict.timedOut, true);
  assert.equal(verdict.qualified, false);
  assert.equal(verdict.stubLaunches, 0);
  assert.equal(verdict.error, 'OpenCode run timed out after 2500 ms.');
  const port = await readFile(path.join(root, 'capture', 'descendant-port.txt'), 'utf8');
  const config = JSON.parse(await readFile(path.join(root, 'project', 'opencode.json'), 'utf8'));
  for (const url of [`http://127.0.0.1:${port}`, config.provider.plan84.options.baseURL]) {
    await assert.rejects(fetch(url, { signal: AbortSignal.timeout(1_000) }),
      (error) => error.cause?.code === 'ECONNREFUSED');
  }
});

test('refuses an otherwise successful run whose detached writer outlives the quiet deadline', async () => {
  const { root, verdict } = await fake({ mode: 'detached-writer', timeoutMs: 2_500 });
  assert.deepEqual(verdict, {
    sessionId: 'ses_plan84_fixture', projectWorktree: path.join(root, 'project'), toolResultExact: true,
    versionOk: true, providerRequests: 3, titleRequests: 1, toolOffered: true, stubLaunches: 1, toolCompleted: true,
    continuationSeen: true, finalText: true, mismatches: [], foreignInstructions: [], timedOut: false,
    quiet: false, qualified: false,
  });
});
