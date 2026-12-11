import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { directoryDigest, kernelLockAddress, kernelLockStrategy } from '../src/home/lib/kernel-lock.mjs';
import { withOccupancySetLock } from '../src/home/lib/occupancy-set-lock.mjs';
import { withWriterTreeLock, writerTreeKey } from '../src/home/lib/writer-tree-lock.mjs';
import { removeTempTree, withTempTree } from './temp-tree.mjs';

test('the writer tree key uses the directory identity and a dedicated suffix', async () => {
  await withTempTree('writer-tree-key-', async (root) => {
    const tree = path.join(root, 'tree');
    const oldTree = path.join(root, 'old-tree');
    await fs.mkdir(tree);

    const key = writerTreeKey(tree);
    assert.match(key, /^[a-f0-9]{64}$/);
    assert.equal(writerTreeKey(tree), key);
    assert.equal(key, directoryDigest(tree, { suffix: 'writer-tree' }));
    assert.notEqual(key, directoryDigest(tree));

    // Keep the old directory alive until replacement so its inode cannot be reused.
    await fs.rename(tree, oldTree);
    assert.equal(writerTreeKey(tree), null);
    assert.equal(writerTreeKey(oldTree), key);
    await fs.mkdir(tree);
    await removeTempTree(oldTree);
    assert.notEqual(writerTreeKey(tree), key);
  });
});

test('a missing tree refuses before acquisition or callback', async () => {
  await withTempTree('writer-tree-missing-', async (root) => {
    const tree = path.join(root, 'missing');
    assert.equal(writerTreeKey(tree), null);
    const result = await withWriterTreeLock(tree, () => assert.fail('callback ran'), {
      platform: 'linux',
      acquireLock: () => assert.fail('acquisition was attempted'),
    });
    assert.deepEqual(result, { held: false, reason: 'writer-tree-missing' });
  });
});

test('a non-directory propagates the directory digest error', async () => {
  await withTempTree('writer-tree-file-', async (root) => {
    const file = path.join(root, 'file');
    await fs.writeFile(file, '');
    assert.throws(() => writerTreeKey(file), /is not a directory/);
    await assert.rejects(withWriterTreeLock(file, () => assert.fail('callback ran'), {
      platform: 'linux',
      acquireLock: () => assert.fail('acquisition was attempted'),
    }), /is not a directory/);
  });
});

test('Darwin returns the D38 legacy result before acquisition or callback', async () => {
  await withTempTree('writer-tree-darwin-', async (tree) => {
    const result = await withWriterTreeLock(tree, () => assert.fail('callback ran'), {
      platform: 'darwin',
      acquireLock: () => assert.fail('acquisition was attempted'),
    });
    assert.deepEqual(result, { held: false, legacy: true, reason: 'writer-tree-lock-unsupported' });
  });
});

test('acquisition uses the writer tree address and bounded retries and reports errors', async () => {
  await withTempTree('writer-tree-error-', async (tree) => {
    const platform = 'linux';
    let options;
    const result = await withWriterTreeLock(tree, () => assert.fail('callback ran'), {
      platform,
      now: () => 0,
      acquireLock: (lockOptions) => {
        options = lockOptions;
        throw new Error('injected acquisition failure');
      },
    });
    assert.deepEqual(result, {
      held: false, reason: 'writer-tree-lock-error', detail: 'injected acquisition failure',
    });

    const { answerTimeoutMs, parseAnswer, ...acquisition } = options;
    const holder = { pid: process.pid, requestedAt: '1970-01-01T00:00:00.000Z' };
    assert.deepEqual(acquisition, {
      address: kernelLockAddress('writer-tree', writerTreeKey(tree), platform),
      holder, waitMs: 1_000, retryMs: 25, queryHolder: true, label: 'writer tree lock',
    });
    assert.ok(answerTimeoutMs > 0 && answerTimeoutMs <= acquisition.waitMs);
    assert.deepEqual(parseAnswer(JSON.stringify(holder)), holder);
    assert.equal(parseAnswer('unreadable reply'), null);
  });
});

test('the wrapper returns contention immediately after the bounded acquisition declines', async () => {
  await withTempTree('writer-tree-refusal-', async (tree) => {
    let attempts = 0;
    const result = await withWriterTreeLock(tree, () => assert.fail('callback ran'), {
      platform: 'linux',
      acquireLock: async () => {
        assert.equal(++attempts, 1);
        return { held: false, holder: null };
      },
    });
    assert.deepEqual(result, { held: false, reason: 'writer-tree-busy', holder: null });
    assert.equal(attempts, 1);
  });
});

if (kernelLockStrategy()) {
  test('the native tree lock reports the holder and is available after release', async () => {
    await withTempTree('writer-tree-busy-', async (tree) => {
      const key = writerTreeKey(tree);
      const first = await withWriterTreeLock(tree, async (treeKey) => {
        assert.equal(treeKey, key);
        const second = await withWriterTreeLock(tree, () => assert.fail('second callback ran'));
        assert.equal(second.held, false);
        assert.equal(second.reason, 'writer-tree-busy');
        assert.ok(second.holder);
        assert.equal(second.holder.pid, process.pid);
        assert.equal(second.holder.requestedAt, '1970-01-01T00:00:00.000Z');
        return 'first';
      }, { now: () => 0 });
      assert.deepEqual(first, { held: true, treeKey: key, value: 'first' });

      const next = await withWriterTreeLock(tree, () => 'next');
      assert.deepEqual(next, { held: true, treeKey: key, value: 'next' });
    });
  });

  test('the native tree lock is released when the callback throws', async () => {
    await withTempTree('writer-tree-throw-', async (tree) => {
      const failure = new Error('callback failed');
      await assert.rejects(withWriterTreeLock(tree, async () => { throw failure; }), (error) => error === failure);

      const next = await withWriterTreeLock(tree, () => 'next');
      assert.deepEqual(next, { held: true, treeKey: writerTreeKey(tree), value: 'next' });
    });
  });

  test('native locks on different trees can be held at the same time', async () => {
    await withTempTree('writer-tree-independent-', async (root) => {
      const other = path.join(root, 'other-tree');
      await fs.mkdir(other);

      const result = await withWriterTreeLock(root, () => withWriterTreeLock(other, (treeKey) => treeKey));
      const otherKey = writerTreeKey(other);
      assert.deepEqual(result, {
        held: true, treeKey: writerTreeKey(root), value: { held: true, treeKey: otherKey, value: otherKey },
      });
    });
  });

  test('the occupancy set lock can be acquired while holding the native tree lock', async () => {
    await withTempTree('writer-tree-occupancy-', async (root) => {
      const result = await withWriterTreeLock(root, () => withOccupancySetLock(() => 'both held', { root }));
      assert.deepEqual(result, {
        held: true, treeKey: writerTreeKey(root), value: { held: true, value: 'both held' },
      });
    });
  });
}
