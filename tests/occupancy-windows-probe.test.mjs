import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { probeWindowsStorage, WINDOWS_OCCUPANCY_PROBE_SCRIPT_DIGEST } from '../src/home/lib/occupancy-windows-probe.mjs';

const ENV = { SystemRoot: 'D:\\Windows' };
const RESTRICTED_STATUS = 78;
const DIRECTORY = "C:\\Users\\O'Neil [é]\\occupancy";
const FACTS = {
  requested: DIRECTORY,
  userSid: 'S-1-5-21-1',
  components: [],
  disk: { fileSystem: 'NTFS', driveType: 3, volumeSerial: '415F1E63' },
  shellFolders: {},
  syncRoots: [],
  profile: { roaming: false, status: 0 },
};

function unverified(detail) {
  return { ok: false, reason: 'storage-unverified', detail };
}

for (const [label, result, detail] of [
  ['reported spawn error', { error: { code: 'ENOENT' } }, 'spawn-error'],
  ['timeout', { error: { code: 'ETIMEDOUT' } }, 'timeout'],
  ['timeout with a restricted exit status', { error: { code: 'ETIMEDOUT' }, status: RESTRICTED_STATUS }, 'timeout'],
  ['non-zero exit', { status: 1, stdout: JSON.stringify(FACTS) }, 'exit-1'],
  ['exit 77', { status: 77, stdout: JSON.stringify(FACTS) }, 'exit-77'],
  ['restricted language with valid-looking stdout', {
    status: RESTRICTED_STATUS, stdout: JSON.stringify(FACTS),
  }, 'restricted-language-mode'],
  ['oversized stdout in bytes', { status: 0, stdout: 'é'.repeat(128 * 1024 + 1) }, 'stdout-too-large'],
  ['capture buffer overflow', { error: { code: 'ENOBUFS' } }, 'stdout-too-large'],
  ['non-JSON output', { status: 0, stdout: 'diagnostic text' }, 'malformed-output'],
  ['a JSON array', { status: 0, stdout: '[]' }, 'malformed-output'],
  ['wrong echoed path', { status: 0, stdout: JSON.stringify({ ...FACTS, requested: 'C:\\other' }) }, 'requested-path'],
]) {
  test('refuses PowerShell ' + label, async () => {
    assert.deepEqual(await probeWindowsStorage(DIRECTORY, {
      env: ENV,
      capture: async () => result,
    }), unverified(detail));
  });
}

test('refuses a thrown spawn error', async () => {
  const capture = async () => { throw Object.assign(new Error('missing executable'), { code: 'ENOENT' }); };
  assert.deepEqual(await probeWindowsStorage(DIRECTORY, { env: ENV, capture }), unverified('spawn-error'));
});

test('refuses without invoking capture when SystemRoot is missing', async (t) => {
  const capture = t.mock.fn();
  assert.deepEqual(await probeWindowsStorage(DIRECTORY, { env: {}, capture }), unverified('missing-system-root'));
  assert.equal(capture.mock.callCount(), 0);
});

test('passes the path through the child environment and guards collection with a CLM-compatible check', async () => {
  const result = await probeWindowsStorage(DIRECTORY, {
    env: ENV,
    timeoutMs: 4567,
    capture: async (executable, args, options) => {
      assert.equal(executable, 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
      assert.deepEqual(args.slice(0, -1), [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand',
      ]);
      assert.deepEqual(options, {
        windowsHide: true,
        timeout: 4567,
        env: { ...ENV, LLM_BRIDGE_OCCUPANCY_PATH: DIRECTORY },
      });
      const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
      assert.equal(WINDOWS_OCCUPANCY_PROBE_SCRIPT_DIGEST, createHash('sha256').update(script, 'utf8').digest('hex'));
      assert.ok(script.includes('$env:LLM_BRIDGE_OCCUPANCY_PATH'));
      assert.ok(!script.includes(DIRECTORY));
      assert.ok(!script.includes("O'Neil"));
      assert.ok(script.trimStart().startsWith([
        "$ErrorActionPreference = 'Stop'",
        `if ("$($ExecutionContext.SessionState.LanguageMode)" -ne 'FullLanguage') { exit ${RESTRICTED_STATUS} }`,
        '$requested = $env:LLM_BRIDGE_OCCUPANCY_PATH',
      ].join('\n')));
      // D45 R3/R4 constrain the decoded Windows PowerShell source, including its native invocations.
      assert.doesNotMatch(script, /::|\b(?:Add-Type|New-Object|Get-Volume|Get-WmiObject)\b/i);
      assert.doesNotMatch(script, /\[[A-Za-z][\w.]*\]|\.[A-Za-z]\w*\(/);
      assert.doesNotMatch(script, /(?<!\$env:SystemRoot\\System32\\whoami)\.exe\b/i);
      assert.deepEqual(script.match(/\.exe\b/gi), ['.exe']);
      assert.equal(script.match(/\bConvertTo-Json\b/g)?.length, 1);
      return { status: 0, stdout: JSON.stringify(FACTS) };
    },
  });
  assert.deepEqual(result, { ok: true, facts: FACTS });
});

test('Windows PowerShell exits silently in ConstrainedLanguage', { skip: process.platform !== 'win32' }, async () => {
  let child;
  const result = await probeWindowsStorage(DIRECTORY, {
    capture: async (executable, args, options) => {
      const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
      const constrained = "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\n" + script;
      const encoded = Buffer.from(constrained, 'utf16le').toString('base64');
      child = spawnSync(executable, [...args.slice(0, -1), encoded], { ...options, encoding: 'utf8' });
      return child;
    },
  });
  assert.ok(child, JSON.stringify(result));
  assert.ifError(child.error);
  assert.equal(child.status, RESTRICTED_STATUS, child.stderr);
  assert.equal(child.stdout, '');
  assert.deepEqual(result, unverified('restricted-language-mode'));
});
