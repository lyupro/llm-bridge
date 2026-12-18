import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  classifySandboxSetupFile, removeSandboxSetupFiles, sandboxSetupRootForHome,
} from '../../cli/sandbox-setup-removal.mjs';
import { accountStateDirInHome } from '../../src/home/lib/brand-home.mjs';
import {
  cooldownSandboxSetup, pendingSandboxSetup, readySandboxSetup, SANDBOX_SETUP_COOLDOWN_MS,
} from '../../src/home/lib/runner/sandbox-setup-record.mjs';
import { sandboxSetupLockAddress } from '../../src/home/lib/runner/sandbox-setup-transaction.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const key = 'a'.repeat(64);
const otherKey = 'b'.repeat(64);
const time = Date.UTC(2026, 11, 18, 12);
const common = { setupKey: key, token: 'test', now: time };
const ready = readySandboxSetup({ ...common, modeKey: key, fingerprint: null, observation: null });
const cooldown = (retryAt) => cooldownSandboxSetup({ ...common, retryAt });
const pending = pendingSandboxSetup(common);
const grace = SANDBOX_SETUP_COOLDOWN_MS;
const iso = (ms) => new Date(ms).toISOString();
const temporary = (setupKey) => `${setupKey}.json.00000000-0000-4000-8000-000000000001.tmp`;

async function fixture(t) {
  const brandRoot = makeTempTree('setup-removal-');
  t.after(() => removeTempTree(brandRoot));
  const root = path.join(brandRoot, 'state', 'sandbox-setup');
  await fs.mkdir(root, { recursive: true });
  const rows = [];
  const outcomes = [];
  const events = [];
  const add = (relative, result, reason) => outcomes.push({ relative, result, reason });
  const write = async (name, value, mtime = time) => {
    const file = path.join(root, name);
    await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
    await fs.utimes(file, new Date(mtime), new Date(mtime));
    rows.push({ ...classifySandboxSetupFile(name), relative: `state/sandbox-setup/${name}`, reason: 'purge' });
    return file;
  };
  const lock = async ({ address, waitMs, retry }) => {
    assert.equal(waitMs, 0);
    assert.equal(retry, false);
    events.push(['acquire', address]);
    return { held: true, release: () => events.push(['release', address]) };
  };
  const remove = (acquire = lock) => removeSandboxSetupFiles({
    brandRoot, root, rows, add, now: () => time, lock: acquire,
  });
  return { root, outcomes, events, write, remove, lock };
}

test('sandbox setup eligibility requires the matching account state path', () => {
  const profile = path.resolve('private-profile');
  const brand = path.join(profile, '.lyupro', '.llm-bridge');
  const root = path.join(brand, 'state', 'sandbox-setup');
  assert.equal(sandboxSetupRootForHome(brand, () => root), root);
  assert.equal(sandboxSetupRootForHome(path.join(brand, 'moved'), () => root), null);
  assert.equal(sandboxSetupRootForHome(profile, () => root), null);
  assert.equal(sandboxSetupRootForHome(brand, () => root.toUpperCase()), process.platform === 'win32' ? root : null);
  const noProfile = () => { throw Object.assign(new Error('no passwd entry'), { code: 'ENOENT' }); };
  assert.equal(sandboxSetupRootForHome(brand, noProfile), null, 'uninstall survives an account without a profile');
  const occupancy = path.join(brand, 'state', 'occupancy');
  assert.equal(accountStateDirInHome(brand, 'occupancy', occupancy), occupancy);
});

for (const [label, value, mtime, retryAt] of [
  ['ready', ready, time, null],
  ['expired cooldown', cooldown(time - 1000), time, null],
  ['active cooldown', cooldown(time + 5000), time - grace - 5000, time + 5000],
  ['old pending', pending, time - grace - 1000, null],
  ['fresh pending', pending, time - 1000, time + grace - 1000],
  ['old unreadable', '{', time - grace - 1000, null],
  ['fresh unreadable', '{', time - 1000, time + grace - 1000],
  ['future pending mtime', pending, time + 1000, time + grace + 1000],
]) {
  test(`purge rechecks ${label} under the sandbox setup lock`, async (t) => {
    const tree = await fixture(t);
    const file = await tree.write(`${key}.json`, value, mtime);
    const address = sandboxSetupLockAddress(tree.root, key);
    await tree.remove();
    assert.deepEqual(tree.events, [['acquire', address], ['release', address]]);
    if (retryAt === null) {
      assert.equal(tree.outcomes[0].result, 'removed');
      await assert.rejects(fs.lstat(file), { code: 'ENOENT' });
    } else {
      assert.equal(tree.outcomes[0].result, 'blocked');
      assert.ok(tree.outcomes[0].reason.includes(`run uninstall --purge again at or after ${iso(retryAt)}`));
      assert.equal(await fs.readFile(file, 'utf8'), typeof value === 'string' ? value : JSON.stringify(value));
    }
  });
}

test('the record and its temporary share a lock, and an orphan uses the key from its name', async (t) => {
  const tree = await fixture(t);
  const files = [
    await tree.write(`${key}.json`, ready),
    await tree.write(temporary(key), 'staged'),
    await tree.write(temporary(otherKey), 'orphan'),
  ];
  await tree.remove(async (options) => {
    const lease = await tree.lock(options);
    return {
      ...lease,
      async release() {
        const removed = options.address === sandboxSetupLockAddress(tree.root, key) ? files.slice(0, 2) : files.slice(2);
        for (const file of removed) await assert.rejects(fs.lstat(file), { code: 'ENOENT' });
        lease.release();
      },
    };
  });
  assert.deepEqual(tree.events, [key, otherKey].flatMap((digest) => {
    const address = sandboxSetupLockAddress(tree.root, digest);
    return [['acquire', address], ['release', address]];
  }));
  assert.deepEqual(tree.outcomes.map(({ result }) => result), ['removed', 'removed', 'removed']);
});

test('a late active record makes its planned orphan temporary unsafe to remove', async (t) => {
  const tree = await fixture(t);
  const side = await tree.write(temporary(key), 'staged');
  const main = path.join(tree.root, `${key}.json`);
  const active = cooldown(time + 5000);
  await tree.remove(async (options) => {
    const lease = await tree.lock(options);
    await fs.writeFile(main, JSON.stringify(active), 'utf8');
    return lease;
  });
  assert.equal(tree.outcomes[0].result, 'blocked');
  assert.ok(tree.outcomes[0].reason.includes(iso(time + 5000)));
  assert.equal(await fs.readFile(side, 'utf8'), 'staged');
  assert.deepEqual(JSON.parse(await fs.readFile(main, 'utf8')), active);
});

test('a held lock keeps both the record and its temporary', async (t) => {
  const tree = await fixture(t);
  const main = await tree.write(`${key}.json`, ready);
  const side = await tree.write(temporary(key), 'staged');
  let attempts = 0;
  await tree.remove(async (options) => {
    attempts++;
    assert.equal(options.address, sandboxSetupLockAddress(tree.root, key));
    return { held: false };
  });
  assert.equal(attempts, 1);
  for (const outcome of tree.outcomes) {
    assert.equal(outcome.result, 'blocked');
    assert.match(outcome.reason, /lock held; run uninstall --purge again/);
  }
  assert.equal(await fs.readFile(side, 'utf8'), 'staged');
  assert.deepEqual(JSON.parse(await fs.readFile(main, 'utf8')), ready);
});
