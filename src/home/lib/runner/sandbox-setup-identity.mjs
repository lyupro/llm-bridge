/** Identifies the effective Codex setup and fingerprints the files that govern sandbox reuse. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveCodexHome } from '../codex-home.mjs';

// OW-134 D2: changing the probe arguments or UTF-8 flags invalidates previously observed modes.
export const SANDBOX_PROBE_POLICY_REVISION = 1;
const MISSING = 'missing';

const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;

function digest(fields) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

function absoluteHome(codexHome) {
  if (!nonempty(codexHome) || !path.isAbsolute(codexHome)) {
    throw new TypeError('codexHome must be a canonical absolute path');
  }
  return path.resolve(codexHome);
}

export function sandboxSetupIdentity({ env = process.env, homedir } = {}) {
  let codexHome = path.resolve(resolveCodexHome({ env, homedir }));
  try {
    codexHome = fs.realpathSync.native(codexHome);
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  }
  return { codexHome, host: os.hostname(), user: os.userInfo().username };
}

export function sandboxSetupKey({ codexHome, host, user }) {
  if (!nonempty(host) || !nonempty(user)) throw new TypeError('host and user are required');
  // Use sandboxSetupIdentity to resolve the effective home, including aliases, before keying it.
  return digest([absoluteHome(codexHome), host.toLowerCase(), user.toLowerCase()]);
}

export function sandboxModeKey({ executable, version, backend, sandboxMode, policyRevision }) {
  if (![executable, version, backend, sandboxMode].every(nonempty)
    || !Number.isSafeInteger(policyRevision) || policyRevision < 1) {
    throw new TypeError('executable, version, backend, sandboxMode and policyRevision are required');
  }
  return digest([executable, version, backend, sandboxMode, policyRevision]);
}

function fileStamp(file) {
  try {
    // OW-134 D2: the account file contains secrets, so use only file metadata as evidence.
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return stat?.isFile() ? { size: stat.size, mtimeMs: stat.mtimeMs } : MISSING;
  } catch (error) {
    if (error?.code === 'ENOTDIR') return MISSING;
    throw error;
  }
}

export function sandboxSetupFingerprint(codexHome) {
  const home = absoluteHome(codexHome);
  return {
    setupMarker: fileStamp(path.join(home, '.sandbox', 'setup_marker.json')),
    sandboxUsers: fileStamp(path.join(home, '.sandbox-secrets', 'sandbox_users.json')),
  };
}
