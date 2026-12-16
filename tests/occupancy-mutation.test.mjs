import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { acquireOccupancyStorageCore } from '../src/home/lib/occupancy-acquisition-core.mjs';
import { buildOccupancyMarker, OCCUPANCY_MARKER_FILE, occupancyRecordFile } from '../src/home/lib/occupancy-format.mjs';
import { applyOccupancyMutation } from '../src/home/lib/occupancy-mutation.mjs';
import { createOccupancyWriter } from '../src/home/lib/occupancy-writer.mjs';
import { withTempTree } from './temp-tree.mjs';

const marker = buildOccupancyMarker({ treeKeys: [] });
const markerPublication = { file: OCCUPANCY_MARKER_FILE, record: marker };
const publishMarker = () => ({ ok: true, publications: [markerPublication] });
const treeKey = 'a'.repeat(64);
const recordPublication = { file: occupancyRecordFile(treeKey), record: { treeKey, state: 'idle' } };

async function linuxStats(file) {
  const stats = await fs.lstat(file, { bigint: true });
  return {
    dev: Number(stats.dev),
    ino: stats.ino,
    uid: 1000,
    mode: 0o40700,
    isDirectory: stats.isDirectory.bind(stats),
    isSymbolicLink: stats.isSymbolicLink.bind(stats),
  };
}

async function withQualifiedRoot(root, work) {
  await fs.mkdir(root);
  const { dev } = await fs.lstat(root, { bigint: true });
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
  const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
  const platform = 'linux';
  const result = await acquireOccupancyStorageCore({
    root, platform, windowsAdmissionOpen: false, monotonicNow: () => 0,
    lstat: linuxStats,
    probes: {
      stat: linuxStats,
      readFile: async () => `31 20 ${major}:${minor} / / rw,relatime - ext4 disk rw\n`,
      getuid: () => 1000,
    },
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  const file = path.join(root, OCCUPANCY_MARKER_FILE);
  const apply = (decide = publishMarker, options = {}) => applyOccupancyMutation(result.qualification, decide, {
    root, platform, now: () => 0, withSetLock: async (run) => ({ held: true, value: await run() }), ...options,
  });
  return work({ root, file, apply });
}

function mutationFixture(work) {
  return withTempTree('occupancy-mutation-', async (tree) => {
    const temporaryRoot = await fs.realpath(tree);
    if (process.platform !== 'win32') return withQualifiedRoot(path.join(temporaryRoot, 'store'), work);

    // D45 closes Windows admission, so present the real temporary drive as a POSIX root for the injected probe.
    assert.match(temporaryRoot, /^[a-z]:\\/i);
    const root = path.posix.join(temporaryRoot.slice(2).replaceAll('\\', '/'), 'store');
    const cwd = process.cwd();
    if (path.parse(temporaryRoot).root.toLowerCase() === path.parse(cwd).root.toLowerCase()) {
      return withQualifiedRoot(root, work);
    }
    process.chdir(temporaryRoot);
    try {
      return await withQualifiedRoot(root, work);
    } finally {
      process.chdir(cwd);
    }
  });
}

test('rereads under the set lock and publishes and verifies each file in order', () => mutationFixture(async ({ root, file, apply }) => {
  const writer = createOccupancyWriter({ root });
  writeFileSync(file, JSON.stringify(marker), 'utf8');
  const publications = [markerPublication, recordPublication];
  const events = [];
  const result = await apply((store) => {
    events.push('decide');
    assert.equal(store.status, 'empty');
    return { ok: true, publications };
  }, {
    withSetLock: async (run) => {
      events.push('acquire');
      await fs.unlink(file);
      const value = await run();
      events.push('release');
      return { held: true, value };
    },
    writer: {
      ...writer,
      renameSync(id, temporary, target) {
        events.push(path.basename(target));
        writer.renameSync(id, temporary, target);
      },
    },
  });
  const files = publications.map(({ file: name }) => name);
  assert.deepEqual(result, { ok: true, published: files });
  assert.deepEqual(events, ['acquire', 'decide', ...files, 'release']);
  for (const { file: name, record } of publications) {
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, name), 'utf8')), record);
  }
}));

test('verifies the reread store after publication and before releasing the lock', () => mutationFixture(async ({ apply }) => {
  const events = [];
  const result = await apply(publishMarker, {
    withSetLock: async (run) => {
      events.push('acquire');
      const value = await run();
      events.push('release');
      return { held: true, value };
    },
    verify(store) {
      events.push('verify');
      assert.equal(store.status, 'consistent');
      assert.deepEqual(store.marker, marker);
      return true;
    },
  });
  assert.deepEqual(result, { ok: true, published: [OCCUPANCY_MARKER_FILE] });
  assert.deepEqual(events, ['acquire', 'verify', 'release']);
}));

test('reports set verification failure and names the files already published', () => mutationFixture(async ({ apply }) => {
  assert.deepEqual(await apply(publishMarker, { verify: () => false }), {
    ok: false, reason: 'storage-identity-changed', detail: 'set-verification', published: [OCCUPANCY_MARKER_FILE],
  });
}));

test('refuses a second use of the same qualification before requesting a lock', () => mutationFixture(async ({ apply }) => {
  assert.equal((await apply()).ok, true);
  assert.deepEqual(await apply(publishMarker, { withSetLock: () => assert.fail('requested another lock') }), {
    ok: false, reason: 'storage-unverified', detail: 'qualification-claimed',
  });
}));

test('rejects a root or platform mismatch before requesting a lock', async () => {
  for (const options of [{ root: '/' }, { platform: 'win32' }]) {
    await mutationFixture(async ({ root, apply }) => {
      assert.deepEqual(await apply(publishMarker, { ...options, withSetLock: () => assert.fail('requested a lock') }), {
        ok: false, reason: 'storage-unverified', detail: 'qualification-root',
      });
      assert.deepEqual(await fs.readdir(root), []);
    });
  }
});

test('writes nothing when the clock is stale at 15,001 ms', () => mutationFixture(async ({ root, apply }) => {
  assert.deepEqual(await apply(publishMarker, {
    now: () => 15_001,
    lstat: () => assert.fail('checked the chain after the qualification expired'),
  }), {
    ok: false, reason: 'storage-unverified', detail: 'qualification-stale', ageMs: 15_001,
  });
  assert.deepEqual(await fs.readdir(root), []);
}));

test('accepts 15,000 ms and checks the age again before the next publication', () => mutationFixture(async ({ root, apply }) => {
  const writer = createOccupancyWriter({ root });
  let time = 15_000;
  const result = await apply(() => ({ ok: true, publications: [markerPublication, recordPublication] }), {
    now: () => time,
    writer: {
      ...writer,
      renameSync(id, temporary, target) {
        writer.renameSync(id, temporary, target);
        time = 15_001;
      },
    },
  });
  assert.deepEqual(result, { ok: false, reason: 'storage-unverified', detail: 'qualification-stale', ageMs: 15_001 });
  assert.deepEqual(await fs.readdir(root), [OCCUPANCY_MARKER_FILE]);
}));

test('refuses a vanished root without recreating it', () => mutationFixture(async ({ root, apply }) => {
  await fs.rmdir(root);
  assert.deepEqual(await apply((store) => {
    assert.equal(store.status, 'absent');
    return publishMarker();
  }), {
    ok: false, reason: 'storage-identity-changed', detail: 'chain-before-publication', published: [],
  });
  await assert.rejects(fs.lstat(root), { code: 'ENOENT' });
}));

test('refuses a replaced root without writing into either directory', () => mutationFixture(async ({ root, apply }) => {
  const original = `${root}-original`;
  await fs.rename(root, original);
  await fs.mkdir(root);
  assert.deepEqual(await apply(), {
    ok: false, reason: 'storage-identity-changed', detail: 'chain-before-publication', published: [],
  });
  assert.deepEqual(await fs.readdir(root), []);
  assert.deepEqual(await fs.readdir(original), []);
}));

test('returns a busy set lock refusal without deciding or writing', () => mutationFixture(async ({ root, apply }) => {
  const refusal = { held: false, reason: 'occupancy-set-lock-busy' };
  assert.equal(await apply(() => assert.fail('decided without a lock'), { withSetLock: async () => refusal }), refusal);
  assert.deepEqual(await fs.readdir(root), []);
}));

test('returns the decision refusal without writing', () => mutationFixture(async ({ root, apply }) => {
  const refusal = { ok: false, reason: 'decision-refused' };
  assert.equal(await apply(() => refusal), refusal);
  assert.deepEqual(await fs.readdir(root), []);
}));

test('rejects an invalid decision or escaping filename before any publication', async () => {
  for (const decision of [undefined, { ok: true }, {
    ok: true, publications: [markerPublication, { file: '../outside.json', record: marker }],
  }]) {
    await mutationFixture(async ({ root, apply }) => {
      await assert.rejects(apply(() => decision), TypeError);
      assert.deepEqual(await fs.readdir(root), []);
    });
  }
});

test('reports a read-back mismatch and stops before the next publication', () => mutationFixture(async ({ root, apply }) => {
  const writer = createOccupancyWriter({ root });
  const result = await apply(() => ({ ok: true, publications: [markerPublication, recordPublication] }), {
    writer: {
      ...writer,
      renameSync(id, temporary, target) {
        writeFileSync(temporary, '{}', 'utf8');
        writer.renameSync(id, temporary, target);
      },
    },
  });
  assert.deepEqual(result, {
    ok: false, reason: 'storage-identity-changed', detail: 'read-back', published: [OCCUPANCY_MARKER_FILE],
  });
  assert.deepEqual(await fs.readdir(root), [OCCUPANCY_MARKER_FILE]);
}));

test('reports an ENOENT raised by the publisher and stops before the next publication', () => mutationFixture(async ({ root, apply }) => {
  const writer = createOccupancyWriter({ root });
  const result = await apply(() => ({ ok: true, publications: [markerPublication, recordPublication] }), {
    writer: {
      ...writer,
      openSync() { throw Object.assign(new Error('directory vanished'), { code: 'ENOENT' }); },
    },
  });
  assert.deepEqual(result, { ok: false, reason: 'storage-identity-changed', detail: 'publication', published: [] });
  assert.deepEqual(await fs.readdir(root), []);
}));

test('compares the held descriptor with a fresh root lstat after the matching chain', () => mutationFixture(async ({ root, apply }) => {
  let rootStats = 0;
  const result = await apply(publishMarker, {
    async lstat(file, options) {
      const stats = await fs.lstat(file, options);
      if (file === root && ++rootStats === 3) stats.ino += 1n;
      return stats;
    },
  });
  assert.deepEqual(result, {
    ok: false, reason: 'storage-identity-changed', detail: 'directory-after-publication', published: [OCCUPANCY_MARKER_FILE],
  });
}));
