import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { kernelLockAddress, kernelLockStrategy } from '../src/home/lib/kernel-lock.mjs';
import { holdWriterLiveLock, queryWriterLive } from '../src/home/lib/writer-live-lock.mjs';
import { withWriterTreeLock, writerTreeKey } from '../src/home/lib/writer-tree-lock.mjs';
import { withTempTree } from './temp-tree.mjs';

const requestedAt = '1970-01-01T00:00:00.000Z';

test('Darwin takes the D38 legacy path before acquiring or querying', async () => {
  await withTempTree('writer-live-darwin-', async (tree) => {
    const platform = 'darwin';
    const acquireLock = () => assert.fail('acquisition was attempted');
    const queryLock = () => assert.fail('query was attempted');
    assert.deepEqual(await holdWriterLiveLock(tree, { platform, acquireLock }), {
      held: false, legacy: true, reason: 'writer-live-lock-unsupported',
    });
    assert.deepEqual(await queryWriterLive(tree, { platform, queryLock }), {
      state: 'legacy', reason: 'writer-live-lock-unsupported',
    });
  });
});

test('a missing tree refuses before acquiring or querying', async () => {
  await withTempTree('writer-live-missing-', async (root) => {
    const platform = 'linux';
    const tree = path.join(root, 'missing');
    const acquireLock = () => assert.fail('acquisition was attempted');
    const queryLock = () => assert.fail('query was attempted');
    assert.deepEqual(await holdWriterLiveLock(tree, { platform, acquireLock }), {
      held: false, reason: 'writer-tree-missing',
    });
    assert.deepEqual(await queryWriterLive(tree, { platform, queryLock }), {
      state: 'unknown', reason: 'writer-tree-missing', detail: `Working tree does not exist: ${tree}`,
    });
  });
});

test('acquisition uses D50 naming and bounded retries and reports an error', async () => {
  await withTempTree('writer-live-error-', async (tree) => {
    const platform = 'linux';
    let options;
    assert.deepEqual(await holdWriterLiveLock(tree, {
      platform, now: () => 0,
      acquireLock: (lockOptions) => {
        options = lockOptions;
        throw new Error('injected acquisition failure');
      },
    }), { held: false, reason: 'writer-live-lock-error', detail: 'injected acquisition failure' });

    const { answerTimeoutMs, parseAnswer, ...acquisition } = options;
    const holder = { pid: process.pid, requestedAt };
    assert.deepEqual(acquisition, {
      address: kernelLockAddress('writer-live', writerTreeKey(tree), platform),
      holder, waitMs: 5_000, retryMs: 25, queryHolder: true, label: 'writer live lock',
    });
    assert.ok(answerTimeoutMs > 0 && answerTimeoutMs <= acquisition.waitMs);
    assert.deepEqual(parseAnswer(JSON.stringify(holder)), holder);
    assert.equal(parseAnswer('invalid JSON'), null);
    assert.equal(parseAnswer(JSON.stringify({ pid: 0, requestedAt })), null);
    assert.equal(parseAnswer(JSON.stringify({ pid: process.pid })), null);
  });
});

test('a query preserves an unknown result and recognizes a silent holder', async () => {
  await withTempTree('writer-live-query-', async (tree) => {
    const platform = 'linux';
    const queryLock = ({ address }) => {
      assert.equal(address, kernelLockAddress('writer-live', writerTreeKey(tree), platform));
      return { state: 'unknown', holder: null, detail: 'EACCES' };
    };
    assert.deepEqual(await queryWriterLive(tree, { platform, queryLock }), {
      state: 'unknown', reason: 'writer-live-lock-error', detail: 'EACCES',
    });
    assert.deepEqual(await queryWriterLive(tree, {
      platform, queryLock: () => ({ state: 'held', holder: null }),
    }), { state: 'live', holder: null });
  });
});

function startChild(tree) {
  const moduleUrl = new URL('../src/home/lib/writer-live-lock.mjs', import.meta.url).href;
  const source = `
    import { holdWriterLiveLock } from ${JSON.stringify(moduleUrl)};
    const lock = await holdWriterLiveLock(process.argv[1], { now: () => 0 });
    if (!lock.held) throw new Error(JSON.stringify(lock));
    process.send('ready');
    setInterval(() => {}, 1_000);
  `;
  return spawn(process.execPath, ['--input-type=module', '--eval', source, tree], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true,
  });
}

async function killChild(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  assert.equal(child.kill('SIGKILL'), true);
  await exited;
}

if (kernelLockStrategy()) {
  test('the native query reports free, then this worker, then free after release', async () => {
    await withTempTree('writer-live-local-', async (tree) => {
      assert.deepEqual(await queryWriterLive(tree), { state: 'free' });
      const lock = await holdWriterLiveLock(tree, { now: () => 0 });
      try {
        assert.equal(lock.held, true);
        assert.equal(lock.treeKey, writerTreeKey(tree));
        const query = await queryWriterLive(tree);
        assert.equal(query.state, 'live');
        assert.equal(query.holder?.pid, process.pid);
        assert.equal(query.holder?.requestedAt, requestedAt);
      } finally {
        await lock.release?.();
      }
      assert.deepEqual(await queryWriterLive(tree), { state: 'free' });
    });
  });

  test('a child holds the native lock until hard kill and then another worker can hold it', async () => {
    await withTempTree('writer-live-child-', async (tree) => {
      const child = startChild(tree);
      let contender;
      let next;
      try {
        const [message] = await once(child, 'message', { signal: AbortSignal.timeout(5_000) });
        assert.equal(message, 'ready');
        contender = await holdWriterLiveLock(tree);
        assert.equal(contender.held, false);
        assert.equal(contender.reason, 'writer-live-busy');
        assert.equal(contender.holder?.pid, child.pid);

        const query = await queryWriterLive(tree);
        assert.equal(query.state, 'live');
        assert.equal(query.holder?.pid, child.pid);
        assert.equal(query.holder?.requestedAt, requestedAt);

        await killChild(child);
        assert.deepEqual(await queryWriterLive(tree), { state: 'free' });
        next = await holdWriterLiveLock(tree);
        assert.equal(next.held, true);
      } finally {
        await killChild(child);
        await contender?.release?.();
        await next?.release?.();
      }
    });
  });

  test('concurrent client queries cannot claim the native name', async () => {
    await withTempTree('writer-live-concurrent-', async (tree) => {
      const queryBurst = () => Array.from({ length: 32 }, () => queryWriterLive(tree));
      for (const query of await Promise.all(queryBurst())) {
        assert.deepEqual(query, { state: 'free' });
      }
      const queries = Promise.all(queryBurst());
      const lock = await holdWriterLiveLock(tree);
      try {
        assert.equal(lock.held, true);
        await queries;
        assert.equal((await queryWriterLive(tree)).state, 'live');
      } finally {
        await lock.release?.();
      }
    });
  });

  test('the native writer-live lock coexists with the tree lock and a live lock on another tree', async () => {
    await withTempTree('writer-live-independent-', async (tree) => {
      const other = path.join(tree, 'other');
      await fs.mkdir(other);
      const result = await withWriterTreeLock(tree, async (treeKey) => {
        const first = await holdWriterLiveLock(tree);
        let second;
        try {
          assert.equal(first.held, true);
          assert.equal(first.treeKey, treeKey);
          assert.deepEqual(await queryWriterLive(other), { state: 'free' });
          second = await holdWriterLiveLock(other);
          assert.equal(second.held, true);
          assert.notEqual(second.treeKey, treeKey);
          assert.equal((await queryWriterLive(tree)).state, 'live');
          assert.equal((await queryWriterLive(other)).state, 'live');
        } finally {
          await second?.release?.();
          await first.release?.();
        }
      });
      assert.equal(result.held, true);
    });
  });
}
