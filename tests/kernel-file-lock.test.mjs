import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { tryHoldFileLock } from '../src/home/lib/kernel-file-lock.mjs';
import {
  attemptLockTarget, directoryDigest, kernelLockAddress, kernelLockStrategy,
} from '../src/home/lib/kernel-lock.mjs';
import { withTempTree } from './temp-tree.mjs';

const LOCK_PATH = 'attempt.lock';
const DARWIN_LOCK_FLAGS = 0x0226;
const RUN_ID = 'e772be2d-e57c-4099-9d98-9f2d049fafb8';
const OTHER_RUN_ID = '05a09fb1-01f7-47dd-8c2c-e0604f414278';

function openError(code) {
  return Object.assign(new Error(code), { code });
}

function fakeFile(...results) {
  const opens = [];
  const closes = [];
  const held = new Set();
  return {
    opens,
    closes,
    held,
    open(file, flags) {
      opens.push([file, flags]);
      assert.ok(results.length > 0, 'unexpected open');
      const result = results.shift();
      if (result instanceof Error) throw result;
      held.add(result);
      return result;
    },
    close(descriptor) {
      closes.push(descriptor);
      assert.ok(held.delete(descriptor), 'descriptor closed without a matching open');
    },
  };
}

test('grants only after an independent open of the same path with the same Darwin flags reports contention', () => {
  const file = fakeFile(7, openError('EAGAIN'));
  const release = tryHoldFileLock(LOCK_PATH, file);
  assert.equal(typeof release, 'function');
  assert.deepEqual(file.opens, [[LOCK_PATH, DARWIN_LOCK_FLAGS], [LOCK_PATH, DARWIN_LOCK_FLAGS]]);
  assert.deepEqual([...file.held], [7]);
  release();
  assert.deepEqual([...file.held], []);
});

test('refuses and closes both descriptors when the second open succeeds', () => {
  const file = fakeFile(7, 0);
  assert.throws(() => tryHoldFileLock(LOCK_PATH, file), /self-check failed.*second open succeeded/);
  assert.deepEqual([...file.closes].sort(), [0, 7]);
  assert.deepEqual([...file.held], []);
});

test('reports busy on first-open contention and does not probe or close', () => {
  for (const code of ['EAGAIN', 'EWOULDBLOCK']) {
    const file = fakeFile(openError(code));
    assert.equal(tryHoldFileLock(LOCK_PATH, file), 'in-use');
    assert.deepEqual(file.opens, [[LOCK_PATH, DARWIN_LOCK_FLAGS]]);
    assert.deepEqual(file.closes, []);
  }
});

test('propagates an unexpected first-open error without probing or closing', () => {
  const error = openError('EACCES');
  const file = fakeFile(error);
  assert.throws(() => tryHoldFileLock(LOCK_PATH, file), (thrown) => thrown === error);
  assert.equal(file.opens.length, 1);
  assert.deepEqual(file.closes, []);
  assert.deepEqual([...file.held], []);
});

test('propagates an unexpected probe error and closes the original descriptor', () => {
  const error = openError('EIO');
  const file = fakeFile(7, error);
  assert.throws(() => tryHoldFileLock(LOCK_PATH, file), (thrown) => thrown === error);
  assert.deepEqual(file.closes, [7]);
  assert.deepEqual([...file.held], []);
});

test('release closes the descriptor once even if called twice', () => {
  const file = fakeFile(0, openError('EWOULDBLOCK'));
  const release = tryHoldFileLock(LOCK_PATH, file);
  release();
  release();
  assert.deepEqual(file.closes, [0]);
  assert.deepEqual([...file.held], []);
});

function identity(file) {
  const { dev, ino } = fs.statSync(file, { bigint: true });
  return { dev, ino };
}

test('creates the lock file and preserves its identity and contents across release and reacquisition', () =>
  withTempTree('darwin-lock-', (dir) => {
    const lockPath = path.join(dir, LOCK_PATH);
    let held = false;
    const file = {
      open(target, flags) {
        assert.equal(flags, DARWIN_LOCK_FLAGS);
        if (held) throw openError('EAGAIN');
        // Emulate the Darwin lock while exercising the real file lifecycle on this host.
        const descriptor = fs.openSync(target, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600);
        held = true;
        return descriptor;
      },
      close(descriptor) {
        fs.closeSync(descriptor);
        held = false;
      },
    };

    assert.equal(fs.existsSync(lockPath), false);
    const release = tryHoldFileLock(lockPath, file);
    let originalIdentity;
    try {
      originalIdentity = identity(lockPath);
      fs.writeFileSync(lockPath, 'witness', 'utf8');
    } finally {
      release();
    }
    assert.deepEqual(identity(lockPath), originalIdentity);
    const releaseAgain = tryHoldFileLock(lockPath, file);
    try {
      assert.deepEqual(identity(lockPath), originalIdentity);
      assert.equal(fs.readFileSync(lockPath, 'utf8'), 'witness');
    } finally {
      releaseAgain();
    }
    assert.deepEqual(identity(lockPath), originalIdentity);
  }));

for (const platform of ['win32', 'linux']) {
  test(`${platform} attempt target equals the existing attempt address`, () => {
    assert.equal(attemptLockTarget('run', 'abc', platform), kernelLockAddress('attempt', 'abc', platform));
  });
}

test('Darwin resolves a stable file in the run directory keyed by directory identity and run ID', () =>
  withTempTree('darwin-target-', (runDir) => {
    const otherDir = path.join(runDir, 'other');
    fs.mkdirSync(otherDir);
    const digest = directoryDigest(runDir, { suffix: RUN_ID });
    const target = attemptLockTarget(runDir, digest, 'darwin');
    assert.equal(target.strategy, 'file');
    assert.equal(path.dirname(target.path), runDir);
    assert.deepEqual(attemptLockTarget(runDir, digest, 'darwin'), target);
    const otherRunDigest = directoryDigest(runDir, { suffix: OTHER_RUN_ID });
    assert.notEqual(attemptLockTarget(runDir, otherRunDigest, 'darwin').path, target.path);
    const otherDirDigest = directoryDigest(otherDir, { suffix: RUN_ID });
    assert.notEqual(path.basename(attemptLockTarget(otherDir, otherDirDigest, 'darwin').path), path.basename(target.path));
  }));

test('Darwin rejects a missing directory or a digest that could escape the run directory', () => {
  assert.throws(() => attemptLockTarget('', 'abc', 'darwin'), TypeError);
  assert.throws(() => attemptLockTarget('run', undefined, 'darwin'), TypeError);
  assert.throws(() => attemptLockTarget('run', 'abc/../../../outside', 'darwin'), TypeError);
});

test('an unsupported platform has no attempt target', () => {
  assert.equal(attemptLockTarget('run', 'abc', 'freebsd'), null);
});

test('Darwin still has no generic kernel strategy or address for any purpose', () => {
  assert.equal(kernelLockStrategy('darwin'), null);
  for (const purpose of ['attempt', 'lifecycle', 'order', 'rules-dir']) {
    assert.equal(kernelLockAddress(purpose, 'abc', 'darwin'), null);
  }
});
