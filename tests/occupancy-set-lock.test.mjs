import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { directoryDigest, kernelLockAddress, kernelLockStrategy } from '../src/home/lib/kernel-lock.mjs';
import { occupancySetLockDigest, withOccupancySetLock } from '../src/home/lib/occupancy-set-lock.mjs';
import { removeTempTree, withTempTree } from './temp-tree.mjs';

test('the set digest is stable through store creation and replacement and differs from the tree digest', async () => {
  await withTempTree('occupancy-set-digest-', async (tree) => {
    const root = path.join(tree, 'occupancy');
    const absentDigest = occupancySetLockDigest(root);
    assert.match(absentDigest, /^[a-f0-9]{64}$/);

    await fs.mkdir(root);
    assert.equal(occupancySetLockDigest(root), absentDigest);
    assert.notEqual(directoryDigest(root), absentDigest);

    await removeTempTree(root);
    await fs.mkdir(root);
    assert.equal(occupancySetLockDigest(root), absentDigest);
  });
});

test('Windows paths share a digest across case, slash style, and trailing separators', () => {
  const options = { platform: 'win32' };
  assert.equal(
    occupancySetLockDigest('C:\\Users\\X\\.lyupro\\.llm-bridge\\state\\occupancy', options),
    occupancySetLockDigest('c:/users/x/.lyupro/.llm-bridge/state/occupancy/', options),
  );

  const driveDigest = createHash('sha256').update('llm-bridge/occupancy-set/v1\0c:\\').digest('hex');
  assert.equal(occupancySetLockDigest('C:/', options), driveDigest);
});

test('Linux paths retain case in the digest', () => {
  const options = { platform: 'linux' };
  assert.notEqual(
    occupancySetLockDigest('/home/X/occupancy', options),
    occupancySetLockDigest('/home/x/occupancy', options),
  );
});

test('the digest requires a non-empty string root', () => {
  for (const root of [undefined, null, '', 123, {}]) {
    assert.throws(() => occupancySetLockDigest(root), TypeError);
  }
});

test('unsupported platforms refuse the lock before acquisition or callback', async () => {
  await withTempTree('occupancy-set-unsupported-', async (root) => {
    const result = await withOccupancySetLock(() => assert.fail('callback ran'), {
      root,
      platform: 'darwin',
      acquireLock: () => assert.fail('acquisition was attempted'),
    });
    assert.deepEqual(result, { held: false, reason: 'occupancy-set-lock-unsupported' });
  });
});

test('acquisition uses the set address and bounded retries and reports acquisition errors', async () => {
  await withTempTree('occupancy-set-error-', async (root) => {
    const platform = 'linux';
    const digest = occupancySetLockDigest(root, { platform });
    const result = await withOccupancySetLock(() => assert.fail('callback ran'), {
      root,
      platform,
      now: () => 0,
      acquireLock: (options) => {
        assert.deepEqual(options, {
          address: kernelLockAddress('occupancy-set', digest, platform),
          holder: { pid: process.pid, requestedAt: '1970-01-01T00:00:00.000Z' },
          waitMs: 1_000,
          retryMs: 25,
          queryHolder: false,
          label: 'occupancy set lock',
        });
        throw new Error('injected acquisition failure');
      },
    });
    assert.deepEqual(result, {
      held: false,
      reason: 'occupancy-set-lock-error',
      detail: 'injected acquisition failure',
    });
  });
});

if (kernelLockStrategy()) {
  test('the native lock refuses a second contender until the first releases it', async () => {
    await withTempTree('occupancy-set-busy-', async (root) => {
      const first = await withOccupancySetLock(async () => {
        const second = await withOccupancySetLock(() => assert.fail('second callback ran'), { root });
        assert.deepEqual(second, { held: false, reason: 'occupancy-set-lock-busy' });
        return 'first';
      }, { root });
      assert.deepEqual(first, { held: true, value: 'first' });

      const next = await withOccupancySetLock(() => 'next', { root });
      assert.deepEqual(next, { held: true, value: 'next' });
    });
  });

  test('the native lock is released when the callback throws', async () => {
    await withTempTree('occupancy-set-throw-', async (root) => {
      const failure = new Error('callback failed');
      await assert.rejects(withOccupancySetLock(async () => { throw failure; }, { root }),
        (error) => error === failure);

      const next = await withOccupancySetLock(() => 'next', { root });
      assert.deepEqual(next, { held: true, value: 'next' });
    });
  });
}
