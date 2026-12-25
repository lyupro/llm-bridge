/** OW-134 D5: inventories and removes the account's sandbox setup data only in its own home. */
import fs from 'node:fs';
import path from 'node:path';
import { accountStateDirInHome, resolveSandboxSetupRoot } from '../src/home/lib/brand-home.mjs';
import { classifyHomePath, homeArtifact } from '../src/home/lib/home-registry.mjs';
import { createSandboxSetupRootWriter } from '../src/home/lib/home-write.mjs';
import { acquireKernelLock } from '../src/home/lib/kernel-lock.mjs';
import { SANDBOX_SETUP_COOLDOWN_MS } from '../src/home/lib/runner/sandbox-setup-record.mjs';
import {
  readSandboxSetupRecord, sandboxSetupLockAddress,
} from '../src/home/lib/runner/sandbox-setup-transaction.mjs';
import { setupWaitMs } from '../src/home/lib/runner/startup-timing.mjs';
import { inspectSegments } from './link-segments.mjs';

export const SANDBOX_SETUP_ARTIFACT = 'sandbox-setup';
const artifact = SANDBOX_SETUP_ARTIFACT;
const retry = 'run uninstall --purge again';
const failure = (error) => error.code ?? error.message;

export function sandboxSetupRootForHome(brandRoot, resolveRoot = resolveSandboxSetupRoot) {
  let root;
  try {
    root = resolveRoot();
  } catch {
    // An OS account without a profile entry (a container uid) has no shared folder; uninstall must still work.
    return null;
  }
  return accountStateDirInHome(brandRoot, artifact, root);
}

export function classifySandboxSetupFile(name) {
  const match = classifyHomePath(name, { rootKind: artifact });
  return match && { ...match, removal: homeArtifact(artifact).removal };
}

function findingReason(finding, brandRoot) {
  if (finding.kind === 'link') {
    const relative = path.relative(brandRoot, finding.at).split(path.sep).join('/');
    return `link at ${relative}`;
  }
  return finding.kind === 'error' ? `unreadable: ${finding.code}` : finding.kind;
}

function regularFile(target, brandRoot) {
  let stat;
  const finding = inspectSegments(target, brandRoot, {
    lstat(file) {
      stat = fs.lstatSync(file);
      return stat;
    },
  });
  if (finding.kind !== 'clear') return finding;
  return stat.isFile() ? { kind: 'clear', stat } : { kind: 'not a regular file' };
}

function recordKeepReason(root, brandRoot, key, now) {
  const target = path.join(root, `${key}.json`);
  const finding = regularFile(target, brandRoot);
  if (finding.kind === 'missing') return null;
  if (finding.kind !== 'clear') return `${findingReason(finding, brandRoot)}; ${retry} once resolved`;

  let record;
  try {
    const parsed = readSandboxSetupRecord(target, key);
    if (parsed.kind === 'missing') return null;
    record = parsed.record;
  } catch {
    // A read failure gets the same grace period as malformed bytes (D5 point 7).
  }
  if (record?.state === 'ready') return null;
  // The lock proves the owner is gone. The mtime grace period lets its Codex helpers exit.
  const retryAt = record?.state === 'cooldown' ? Date.parse(record.retryAt)
    : finding.stat.mtimeMs + SANDBOX_SETUP_COOLDOWN_MS;
  if (now() >= retryAt) return null;
  return `${record?.state ?? 'unreadable'} sandbox setup record; ${retry} at or after ${new Date(Math.ceil(retryAt)).toISOString()}`;
}

async function removeFile(writer, root, brandRoot, row, add) {
  const target = path.join(root, path.posix.basename(row.relative));
  const finding = regularFile(target, brandRoot);
  if (finding.kind !== 'clear') {
    add(row.relative, finding.kind === 'missing' ? 'missing' : 'blocked',
      findingReason(finding, brandRoot), artifact);
    return;
  }
  try {
    await writer.unlink(artifact, target);
    add(row.relative, 'removed', row.reason, artifact);
  } catch (error) {
    add(row.relative, error.code === 'ENOENT' ? 'missing' : 'failed', failure(error), artifact);
  }
}

export async function removeSandboxSetupFiles({
  brandRoot, root, rows, add, now = Date.now, lock = acquireKernelLock,
}) {
  const groups = new Map();
  for (const row of rows) {
    const key = path.posix.basename(row.relative).split('.')[0];
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const writer = createSandboxSetupRootWriter(root);
  for (const [key, files] of groups) {
    const block = (reason) => {
      for (const row of files) add(row.relative, 'blocked', reason, artifact);
    };
    const address = sandboxSetupLockAddress(root, key);
    let lease;
    try {
      if (address !== null) lease = await lock({
        address, holder: { pid: process.pid }, waitMs: setupWaitMs('purge'), retry: false,
        queryHolder: false, label: 'sandbox setup lock',
      });
    } catch (error) {
      block(`sandbox setup lock unavailable (${failure(error)}); ${retry} once resolved`);
      continue;
    }
    if (!lease?.held) {
      block(address === null
        ? `sandbox setup lock unavailable on this platform; ${retry} on a supported platform`
        : `sandbox setup lock held; ${retry} after the setup check finishes`);
      continue;
    }
    try {
      // Check even an orphan's record under the lock, since a writer may have created it after consent.
      const keep = recordKeepReason(root, brandRoot, key, now);
      if (keep) block(keep);
      else for (const row of files) await removeFile(writer, root, brandRoot, row, add);
    } finally {
      await lease.release();
    }
  }
}

export async function removeSandboxSetupDirectory({ brandRoot, root, relative, add }) {
  const finding = inspectSegments(root, brandRoot);
  if (finding.kind === 'missing') return;
  if (finding.kind !== 'clear') {
    add(relative, 'kept', findingReason(finding, brandRoot), artifact);
    return;
  }
  try {
    // Nonrecursive rmdir also handles files that arrive after the frozen plan.
    const writer = createSandboxSetupRootWriter(root);
    await writer.rmdir(artifact, root);
    add(relative, 'removed', 'purge', artifact);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) {
      add(relative, 'failed', failure(error), artifact);
    }
  }
}
