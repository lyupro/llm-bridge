/** Supplies isolated stores, Windows facts and counters for D51 acquisition tests. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as pause } from 'node:timers/promises';
import { buildOccupancyEvidence } from '../src/home/lib/occupancy-evidence.mjs';
import { OCCUPANCY_EVIDENCE_FILE } from '../src/home/lib/occupancy-format.mjs';
import { occupancyChainSnapshot } from '../src/home/lib/occupancy-chain.mjs';
import { kernelLockAddress } from '../src/home/lib/kernel-lock.mjs';
import { occupancySetLockDigest } from '../src/home/lib/occupancy-set-lock.mjs';
import { WINDOWS_OCCUPANCY_PROBE_SCRIPT_DIGEST } from '../src/home/lib/occupancy-windows-probe.mjs';
import { withTempTree } from './temp-tree.mjs';

export const WINDOWS_ONLY = { skip: process.platform === 'win32' ? false : 'requires Windows named pipes and directory identities' };
export const NOW_MS = Date.UTC(2026, 9, 1);
export const BOOT_MS = NOW_MS - 25 * 60 * 60 * 1000;
export const ONE_DAY_MS = 24 * 60 * 60 * 1000;
export const FIXTURE_ACCOUNT = { username: 'acquisition-test', homedir: 'C:\\acquisition-test' };

export function qualifyAddress(root, platform) {
  return kernelLockAddress('occupancy-qualify', occupancySetLockDigest(root, { platform }), platform);
}

export function windowsFacts(chain) {
  const [leaf] = chain;
  const userSid = 'S-1-5-21-170001-170002-170003-1001';
  return {
    requested: leaf.path,
    userSid,
    components: chain.map(({ path: entry }) => ({
      path: entry, attributes: 16, sddl: `O:${userSid}D:(A;;FA;;;${userSid})`,
    })),
    disk: { fileSystem: 'NTFS', driveType: 3, volumeSerial: BigInt(leaf.dev).toString(16).padStart(8, '0') },
    shellFolders: {},
    syncRoots: [],
    profile: { roaming: false, status: 0 },
  };
}

export function windowsRecord(chain, overrides = {}) {
  return buildOccupancyEvidence({
    platform: 'win32', root: chain[0].path, account: FIXTURE_ACCOUNT, chain, facts: windowsFacts(chain),
    scriptDigest: WINDOWS_OCCUPANCY_PROBE_SCRIPT_DIGEST, bootTimeMs: BOOT_MS, issuedAtMs: NOW_MS,
    ...overrides,
  });
}

export function observeAcquisition(t, root, platform) {
  const counts = { inspections: 0, lockAttempts: 0, publications: 0 };
  const address = qualifyAddress(root, platform);
  const listen = net.Server.prototype.listen;
  const renameSync = fs.renameSync;
  const listenMock = t.mock.method(net.Server.prototype, 'listen', function (target, ...args) {
    // The kernel self-check uses a second listener with no connection handler.
    if (address !== null && target === address && this.listenerCount('connection') > 0) counts.lockAttempts += 1;
    return listen.call(this, target, ...args);
  });
  const renameMock = t.mock.method(fs, 'renameSync', function (source, target) {
    const result = renameSync.call(this, source, target);
    if (target === path.join(root, OCCUPANCY_EVIDENCE_FILE)) counts.publications += 1;
    return result;
  });
  syncBuiltinESMExports();
  t.after(() => {
    listenMock.mock.restore();
    renameMock.mock.restore();
    syncBuiltinESMExports();
  });
  return counts;
}

export function withWindowsStore(t, work, { absent = false } = {}) {
  return withTempTree('occupancy-acquisition-', async (tree) => {
    const root = path.join(tree, 'store');
    if (!absent) await fsp.mkdir(root);
    const { ok, chain } = await occupancyChainSnapshot(root, { platform: 'win32', lstat: fsp.lstat });
    assert.equal(ok, true);
    const facts = windowsFacts(chain);
    const counts = observeAcquisition(t, root, 'win32');
    const inspected = [];
    const options = {
      root, platform: 'win32', windowsAdmissionOpen: true,
      userInfo: () => FIXTURE_ACCOUNT, wallNow: () => NOW_MS, bootTime: () => BOOT_MS,
      probes: {
        probeWindowsStorage: async (requested) => {
          counts.inspections += 1;
          assert.equal(requested, root);
          if (!absent) {
            inspected.push(chain[0].path);
            return { ok: true, facts };
          }
          const current = await occupancyChainSnapshot(root, { platform: 'win32', lstat: fsp.lstat });
          assert.equal(current.ok, true);
          inspected.push(current.chain[0].path);
          return { ok: true, facts: { ...windowsFacts(current.chain), requested } };
        },
      },
    };
    return work({ tree, root, chain, facts, counts, options, inspected, evidencePath: path.join(root, OCCUPANCY_EVIDENCE_FILE) });
  });
}

export function deferred() {
  let resolve;
  const promise = new Promise((advance) => { resolve = advance; });
  return { promise, resolve };
}

export async function awaitCount(predicate) {
  const deadline = performance.now() + 3_000;
  while (!predicate() && performance.now() < deadline) await pause(5);
  assert.ok(predicate(), 'expected the concurrent callers to reach the barrier');
}
