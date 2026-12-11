import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  probeWindowsStorage,
  sameWindowsChain,
  windowsChainSnapshot,
} from '../src/home/lib/occupancy-windows-probe.mjs';

const ENV = { SystemRoot: 'D:\\Windows' };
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
  ['non-zero exit', { status: 1, stdout: JSON.stringify(FACTS) }, 'exit-1'],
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

test('passes the requested path only through the child environment and uses a CLM-compatible script', async () => {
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
      assert.ok(script.includes('$env:LLM_BRIDGE_OCCUPANCY_PATH'));
      assert.ok(!script.includes(DIRECTORY));
      assert.ok(!script.includes("O'Neil"));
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

function stats(ino = 9_007_199_254_740_993n, symlink = false) {
  return { dev: 1_096_752_739n, ino, isDirectory: () => !symlink, isSymbolicLink: () => symlink };
}

test('snapshots bigint identities through the drive root and skips only missing leading components', async () => {
  const seen = [];
  const result = await windowsChainSnapshot(DIRECTORY, {
    lstat: async (entry, options) => {
      assert.deepEqual(options, { bigint: true });
      seen.push(entry);
      if (entry === DIRECTORY) throw Object.assign(new Error('missing store'), { code: 'ENOENT' });
      return stats();
    },
  });
  assert.deepEqual(seen, [DIRECTORY, "C:\\Users\\O'Neil [é]", 'C:\\Users', 'C:\\']);
  assert.deepEqual(result, {
    ok: true,
    chain: seen.slice(1).map((path) => ({ path, dev: '1096752739', ino: '9007199254740993' })),
  });
});

test('refuses an ancestor link or junction reported by lstat', async () => {
  const lstat = async (entry) => stats(1n, entry === 'C:\\Users');
  assert.deepEqual(await windowsChainSnapshot(DIRECTORY, { lstat }), { ok: false, reason: 'storage-redirected' });
});

test('refuses a missing component above an existing leaf', async () => {
  const lstat = async (entry) => {
    if (entry === 'C:\\Users') throw Object.assign(new Error('missing ancestor'), { code: 'ENOENT' });
    return stats();
  };
  assert.deepEqual(await windowsChainSnapshot(DIRECTORY, { lstat }), unverified('lstat'));
});

test('refuses parent traversal, UNC and drive-relative paths before lstat', async (t) => {
  const lstat = t.mock.fn();
  for (const directory of ['C:\\users\\..\\occupancy', '\\\\server\\share\\occupancy', 'C:occupancy']) {
    assert.deepEqual(await windowsChainSnapshot(directory, { lstat }), unverified('requested-path'));
  }
  assert.equal(lstat.mock.callCount(), 0);
});

test('compares paths case-insensitively and identities exactly at every depth', async () => {
  const before = (await windowsChainSnapshot(DIRECTORY, { lstat: async () => stats() })).chain;
  const equal = before.map((entry) => ({ ...entry, path: entry.path.toUpperCase() }));
  assert.equal(sameWindowsChain(before, equal), true);
  assert.equal(sameWindowsChain(before, equal.slice(1)), false);
  for (const update of [{ path: 'C:\\different' }, { dev: '0' }, { ino: '9007199254740992' }]) {
    const changed = [equal[0], { ...equal[1], ...update }, ...equal.slice(2)];
    assert.equal(sameWindowsChain(before, changed), false);
  }
});
