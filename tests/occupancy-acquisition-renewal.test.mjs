/** Exercises D51 renewal and qualification use with real Windows stores and locks. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as pauseFor } from 'node:timers/promises';
import { test } from 'node:test';
import { acquireOccupancyStorageCore as acquire } from '../src/home/lib/occupancy-acquisition-core.mjs';
import { buildOccupancyMarker, OCCUPANCY_MARKER_FILE } from '../src/home/lib/occupancy-format.mjs';
import { applyOccupancyMutation } from '../src/home/lib/occupancy-mutation.mjs';
import { tryOccupancyQualifyLock } from '../src/home/lib/occupancy-qualify-lock.mjs';
import { readJsonFile } from '../src/home/lib/json-file.mjs';
import { isolatedNodeArgs, makeAccountProfile } from './account-root/launch.mjs';
import {
  BOOT_MS, NOW_MS, ONE_DAY_MS, WINDOWS_ONLY, awaitCount, deferred, windowsRecord, withWindowsStore,
} from './occupancy-acquisition-fixtures.mjs';

test('D51 cold renewal publishes once and returns a fresh, single-use mutation qualification', WINDOWS_ONLY, (t) =>
  withWindowsStore(t, async ({ root, chain, counts, options, evidencePath }) => {
    const monotonicNow = () => counts.publications === 0 ? 100 : 200;
    const acquired = await acquire({ ...options, monotonicNow });
    assert.ok(acquired.ok, JSON.stringify(acquired));
    assert.deepEqual(counts, { inspections: 1, lockAttempts: 1, publications: 1 });
    assert.deepEqual(await readJsonFile(evidencePath), windowsRecord(chain));
    assert.equal(acquired.qualification.startedAt, 200);

    const record = buildOccupancyMarker({ treeKeys: [] });
    const file = OCCUPANCY_MARKER_FILE;
    const decide = () => ({ ok: true, publications: [{ file, record }] });
    const mutate = () => applyOccupancyMutation(acquired.qualification, decide, { root, now: monotonicNow });
    assert.deepEqual(await mutate(), { ok: true, published: [file] });
    assert.deepEqual(await readJsonFile(path.join(root, file)), record);
    assert.deepEqual(await mutate(), { ok: false, reason: 'storage-unverified', detail: 'qualification-claimed' });
  }));

test('D53 cold Windows acquisition propagates a restricted-language refusal without publishing', WINDOWS_ONLY, (t) =>
  withWindowsStore(t, async ({ root, options, counts }) => {
    const probe = t.mock.fn(async () => ({
      ok: false, reason: 'storage-unverified', detail: 'restricted-language-mode',
    }));
    const result = await acquire({ ...options, probes: { probeWindowsStorage: probe } });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'storage-unverified');
    assert.equal(result.evidence.detail, 'restricted-language-mode');
    assert.equal(probe.mock.callCount(), 1);
    assert.equal(counts.publications, 0);
    assert.deepEqual(await fsp.readdir(root), []);
  }));

test('D51 warm Windows acquisition uses evidence without probing, locking or publishing', WINDOWS_ONLY, (t) =>
  withWindowsStore(t, async ({ chain, counts, options, evidencePath }) => {
    await fsp.writeFile(evidencePath, JSON.stringify(windowsRecord(chain)), 'utf8');
    const result = await acquire(options);
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(counts, { inspections: 0, lockAttempts: 0, publications: 0 });
  }));

test('D51 a renewal winner reuses evidence that appeared after its initial read', WINDOWS_ONLY, (t) =>
  withWindowsStore(t, async ({ chain, counts, options, evidencePath }) => {
    let seeded = false;
    const bootTime = () => {
      if (!seeded) {
        fs.writeFileSync(evidencePath, JSON.stringify(windowsRecord(chain)), 'utf8');
        seeded = true;
      }
      return BOOT_MS;
    };
    const result = await acquire({ ...options, bootTime });
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(counts, { inspections: 0, lockAttempts: 1, publications: 0 });
  }));

for (const [label, overrides] of [
  ['different script digest', { scriptDigest: 'a'.repeat(64) }],
  ['different boot time', { bootTimeMs: BOOT_MS - 60_000 }],
  ['expired', { issuedAtMs: NOW_MS - ONE_DAY_MS - 1 }],
]) {
  test(`D51 renews ${label} evidence once`, WINDOWS_ONLY, (t) =>
    withWindowsStore(t, async ({ chain, counts, options, evidencePath }) => {
      await fsp.writeFile(evidencePath, JSON.stringify(windowsRecord(chain, overrides)), 'utf8');
      const acquired = await acquire(options);
      assert.ok(acquired.ok, JSON.stringify(acquired));
      assert.deepEqual(await readJsonFile(evidencePath), windowsRecord(chain));
      assert.deepEqual(counts, { inspections: 1, lockAttempts: 1, publications: 1 });
    }));
}

for (const failed of [false, true]) {
  test(`D51 cold contenders share one ${failed ? 'failed' : 'successful'} inspection`, WINDOWS_ONLY, (t) =>
    withWindowsStore(t, async ({ facts, counts, options }) => {
      const probeEntered = deferred();
      const finishProbe = deferred();
      const probeWindowsStorage = async () => {
        counts.inspections += 1;
        probeEntered.resolve();
        await finishProbe.promise;
        return failed ? { ok: false, reason: 'storage-remote', detail: 'injected-inspection' } : { ok: true, facts };
      };
      const winner = acquire({ ...options, probes: { probeWindowsStorage } });
      const contenders = [];
      const waiting = new Set();
      try {
        await Promise.race([probeEntered.promise, winner.then((result) => assert.fail(JSON.stringify(result)))]);
        for (let index = 0; index < 3; index += 1) {
          contenders.push(acquire({
            ...options,
            pause: async (delay) => {
              waiting.add(index);
              await pauseFor(delay);
            },
          }));
        }
        await awaitCount(() => waiting.size === contenders.length);
      } finally {
        finishProbe.resolve();
        await Promise.allSettled([winner, ...contenders]);
      }

      const [first, ...others] = await Promise.all([winner, ...contenders]);
      assert.deepEqual(counts, { inspections: 1, lockAttempts: 4, publications: failed ? 0 : 1 });
      if (failed) {
        assert.equal(first.reason, 'storage-remote');
        assert.equal(first.evidence.detail, 'injected-inspection');
        for (const other of others) {
          assert.deepEqual(other, { ok: false, reason: 'storage-unverified', detail: 'missing-evidence' });
        }
        const independent = await acquire(options);
        assert.ok(independent.ok, JSON.stringify(independent));
        assert.deepEqual(counts, { inspections: 2, lockAttempts: 5, publications: 1 });
      } else {
        assert.ok(first.ok, JSON.stringify(first));
        for (const other of others) assert.ok(other.ok, JSON.stringify(other));
        assert.equal(new Set([first, ...others].map(({ qualification }) => qualification)).size, 4);
      }
    }));
}

test('D51 a contender refuses after its holder dies without publication', WINDOWS_ONLY, (t) =>
  withWindowsStore(t, async ({ root, options, counts }) => {
    const lockModule = new URL('../src/home/lib/occupancy-qualify-lock.mjs', import.meta.url);
    const script = `
      import { tryOccupancyQualifyLock } from ${JSON.stringify(lockModule.href)};
      const lock = await tryOccupancyQualifyLock({ root: process.argv[1], platform: process.platform, wallNow: Date.now });
      if (!lock.ok) throw new Error(JSON.stringify(lock));
      process.send('held');
      setInterval(() => {}, 1_000);
    `;
    const profile = makeAccountProfile();
    const child = spawn(process.execPath, isolatedNodeArgs(profile, ['--input-type=module', '-e', script, root]), {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (text) => { stderr += text; });
    const closed = once(child, 'close');
    const stopHolder = async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    };
    try {
      const [readiness] = await Promise.race([once(child, 'message'), closed.then(() => [stderr])]);
      assert.equal(readiness, 'held');
      const result = await acquire({ ...options, pause: stopHolder });
      assert.deepEqual(result, { ok: false, reason: 'storage-unverified', detail: 'missing-evidence' });
      assert.deepEqual(counts, { inspections: 0, lockAttempts: 1, publications: 0 });
    } finally {
      await stopHolder();
    }
  }));

test('D51 a contender refuses when its monotonic wait budget expires', WINDOWS_ONLY, (t) =>
  withWindowsStore(t, async ({ options, counts }) => {
    const holder = await tryOccupancyQualifyLock(options);
    assert.ok(holder.ok, JSON.stringify(holder));
    let monotonic = 0;
    const delays = [];
    try {
      const result = await acquire({
        ...options,
        monotonicNow: () => monotonic,
        pause: async (delay) => {
          delays.push(delay);
          monotonic += delay;
        },
      });
      assert.deepEqual(result, { ok: false, reason: 'occupancy-qualify-lock-busy', detail: 'wait-timeout' });
      assert.deepEqual(delays.slice(0, 5), [25, 50, 100, 200, 250]);
      assert.equal(monotonic, 7_000);
      assert.deepEqual(counts, { inspections: 0, lockAttempts: 2, publications: 0 });
    } finally {
      await holder.release();
    }
  }));

test('D51 refuses a store replaced after inspection and before publication', WINDOWS_ONLY, (t) =>
  withWindowsStore(t, async ({ tree, root, options, counts, evidencePath }) => {
    const bootTime = () => {
      if (counts.inspections === 1) {
        fs.renameSync(root, path.join(tree, 'replaced-store'));
        fs.mkdirSync(root);
      }
      return BOOT_MS;
    };
    const result = await acquire({ ...options, bootTime });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'storage-identity-changed');
    assert.equal(result.detail, 'chain-before-publication');
    assert.equal(result.qualification, undefined);
    await assert.rejects(readJsonFile(evidencePath), { code: 'ENOENT' });
    assert.deepEqual(counts, { inspections: 1, lockAttempts: 1, publications: 0 });
  }));

test('D51 an expired publication qualification cannot be refreshed or retried', WINDOWS_ONLY, (t) =>
  withWindowsStore(t, async ({ options, counts }) => {
    const result = await acquire({ ...options, monotonicNow: () => counts.inspections === 0 ? 0 : 15_001 });
    assert.equal(result.ok, false);
    assert.equal(result.detail, 'qualification-stale');
    assert.equal(result.qualification, undefined);
    assert.deepEqual(counts, { inspections: 1, lockAttempts: 1, publications: 0 });
  }));

test('D51 refuses when the published record fails the fresh warm check', WINDOWS_ONLY, (t) =>
  withWindowsStore(t, async ({ options, counts }) => {
    const result = await acquire({ ...options, wallNow: () => NOW_MS + counts.publications * (ONE_DAY_MS + 1) });
    assert.deepEqual(result, { ok: false, reason: 'storage-unverified', detail: 'expired' });
    assert.deepEqual(counts, { inspections: 1, lockAttempts: 1, publications: 1 });
  }));
