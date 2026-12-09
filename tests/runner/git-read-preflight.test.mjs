/** Guards D29/D37 command lookup and refusal order without starting Codex. */
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { CLI_NAMES } from '../../src/home/lib/cli-names.mjs';
import { directoryDigest } from '../../src/home/lib/kernel-lock.mjs';
import { GIT_READ_COMMAND_PROTOCOL as protocol } from '../../src/home/lib/runner/git-read-command.mjs';
import { checkGitReadCommand } from '../../src/home/lib/runner/git-read-preflight.mjs';
import { UTF8_SHELL_POLICY } from '../../src/home/lib/runner/sandbox-flags.mjs';
import { withTempTree } from '../temp-tree.mjs';

const repo = 'C:\\repository with spaces';
const handshake = [CLI_NAMES[0], 'git-read', '--handshake'];
const windowsHandshake = ['cmd', '/d', '/c', ...handshake];

async function check(makeReply, options = {}) {
  return withTempTree('git-read-preflight-', async (homeRoot) => {
    const calls = [];
    const homeId = directoryDigest(homeRoot);
    const expected = { ok: true, outcome: 'handshake', homeRoot: path.resolve(homeRoot), homeId,
      commandProtocol: protocol, homeProtocol: protocol };
    const run = async (...args) => {
      calls.push(args);
      return { status: 0, stdout: `${JSON.stringify(expected)}\n`, ...makeReply?.(expected) };
    };
    const result = await checkGitReadCommand({ agent: 'codex-scout', repo, platform: 'linux', homeRoot, ...options, run });
    assert.equal(calls.length, 1);
    return { result, call: calls[0], expected, homeRoot };
  });
}

test('D37 Windows looks up the CLI by name inside the read-only sandbox', async () => {
  const { call, result, homeRoot, expected } = await check(({ homeRoot: root, ...reply }) => ({
    stdout: `${JSON.stringify({ ...reply, homeRoot: root.toUpperCase() })}\r\n`,
    stderr: 'timeout and blocked by policy',
  }), { platform: 'win32', key: 'reserved-key', binding: 'reserved-binding' });
  const args = ['codex', 'sandbox', '-c', 'windows.sandbox=elevated', ...UTF8_SHELL_POLICY,
    '-c', 'sandbox_mode=read-only', '--', ...windowsHandshake];
  assert.deepEqual(call, [process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${args.join(' ')}"`], {
    windowsVerbatimArguments: true, windowsHide: true, cwd: repo, encoding: 'utf8', timeout: 30_000,
  }]);
  assert.deepEqual(result, { outcome: 'ok', homeRoot, homeId: expected.homeId, protocol });
});

test('D37 Linux starts the by-name handshake directly in the read-only sandbox', async () => {
  const linuxRepo = '/repository with spaces';
  const { call, result, homeRoot, expected } = await check(undefined, {
    repo: linuxRepo, timeoutMs: 1500, key: 'reserved-key', binding: 'reserved-binding',
  });
  assert.deepEqual(call, ['codex', ['sandbox', ...UTF8_SHELL_POLICY, '-c', 'sandbox_mode=read-only', '--', ...handshake],
    { cwd: linuxRepo, encoding: 'utf8', timeout: 1500 }]);
  assert.deepEqual(result, { outcome: 'ok', homeRoot, homeId: expected.homeId, protocol });
});

test('D37 skips macOS without spawning', async () => {
  const result = await checkGitReadCommand({ platform: 'darwin', run: () => assert.fail('unexpected spawn') });
  assert.deepEqual(result, { outcome: 'skipped' });
});

test('a supported platform requires a repository before spawning', async () => {
  await assert.rejects(() => checkGitReadCommand({
    platform: 'linux', agent: 'codex-scout', run: () => assert.fail('unexpected spawn'),
  }), /requires a repository path/);
});

test('the handshake compares the resolved root and honors explicitly supplied identity and protocol', async () => {
  await withTempTree('git-read-preflight-', async (root) => {
    const homeRoot = `${root}${path.sep}.`;
    const homeId = 'supplied-id';
    const protocol = 42;
    const run = () => ({ status: 0, stdout: JSON.stringify({
      ok: true, outcome: 'handshake', homeRoot: path.resolve(root), homeId,
      commandProtocol: protocol, homeProtocol: protocol,
    }) });
    const result = await checkGitReadCommand({ agent: 'codex-scout', repo, platform: 'linux',
      homeRoot, homeId, protocol, run });
    assert.deepEqual(result, { outcome: 'ok', homeRoot, homeId, protocol });
  });
});

for (const [cause, makeReply, observed] of [
  ['spawn-failed', () => ({ error: { code: 'ENOENT' }, status: 1, stdout: 'malformed' })],
  ['timeout', () => ({ error: { code: 'ETIMEDOUT' }, status: 1, stdout: 'malformed' })],
  ['exit-status', () => ({ status: 1, stdout: 'malformed' }), 1],
]) {
  test(`D37 refuses ${cause} before inspecting stdout`, async () => {
    const stderr = `prefix to discard\n${'x'.repeat(300)}`;
    const { result } = await check((reply) => ({ ...makeReply(reply), stderr }), { platform: 'win32' });
    assert.equal(result.outcome, 'refused');
    assert.equal(result.cause, cause);
    assert.equal(result.command, windowsHandshake.join(' '));
    assert.equal(result.observed, observed);
    assert.equal(result.stderrTail, stderr.slice(-300));
  });
}

test('a rejected spawn is refused', async () => {
  const { result } = await check(() => { throw Object.assign(new Error('spawn failed'), { code: 'ENOENT' }); });
  assert.equal(result.outcome, 'refused');
  assert.equal(result.cause, 'spawn-failed');
});

for (const [name, output] of [
  ['empty line', () => ' \n'],
  ['malformed JSON', () => `${'x'.repeat(310)}\n`],
  ['two JSON lines', (reply) => `${reply}\n${reply}\n`],
  ['trailing text', (reply) => `${reply} trailing text\n`],
  ['trailing blank line', (reply) => `${reply}\n\n`],
  ['non-object JSON', () => 'null\n'],
  ['wrong ok flag', () => JSON.stringify({ ok: 1, outcome: 'handshake' })],
  ['wrong outcome', () => JSON.stringify({ ok: true, outcome: 'other' })],
]) {
  test(`D37 refuses ${name} as malformed-output`, async () => {
    let stdout;
    const { result } = await check((reply) => {
      stdout = output(JSON.stringify(reply));
      return { stdout, stderr: JSON.stringify(reply) };
    });
    assert.equal(result.outcome, 'refused');
    assert.equal(result.cause, 'malformed-output');
    assert.equal(result.observed, stdout.slice(-300));
  });
}

for (const [cause, field, wrongValue] of [
  ['command-protocol-mismatch', 'commandProtocol', protocol + 1],
  ['home-protocol-mismatch', 'homeProtocol', String(protocol)],
  ['home-root-mismatch', 'homeRoot', '/different-home'],
  ['home-id-mismatch', 'homeId', 'different-home-id'],
]) {
  test(`D37 reports ${cause} before any later mismatch`, async () => {
    const { result, expected } = await check((reply) => {
      const bad = { commandProtocol: null, homeProtocol: null, homeRoot: null, homeId: null };
      for (const key of Object.keys(bad)) {
        if (key === field) break;
        bad[key] = reply[key];
      }
      return { stdout: `${JSON.stringify({ ...reply, ...bad, [field]: wrongValue })}\n` };
    });
    assert.deepEqual(result, { outcome: 'refused', cause, command: handshake.join(' '),
      expected: expected[field], observed: wrongValue, stderrTail: '' });
  });
}

test('D37 Linux compares home root case exactly', async () => {
  const { result } = await check((reply) => ({
    stdout: JSON.stringify({ ...reply, homeRoot: reply.homeRoot.toUpperCase() }),
  }));
  assert.equal(result.outcome, 'refused');
  assert.equal(result.cause, 'home-root-mismatch');
});

test('D37 Windows refuses a non-string home root', async () => {
  const { result } = await check((reply) => ({
    stdout: JSON.stringify({ ...reply, homeRoot: { toLowerCase: 1 } }),
  }), { platform: 'win32' });
  assert.equal(result.outcome, 'refused');
  assert.equal(result.cause, 'home-root-mismatch');
});
