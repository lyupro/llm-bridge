// Shared fixtures keep both git-binding suites on the same record and worker identity setup.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempTree } from '../temp-tree.mjs';
import { readJsonFileSync } from '../../src/home/lib/json-file.mjs';
import { PROCESS_START_TOLERANCE_MS } from '../../src/home/lib/process-identity.mjs';
import {
  GIT_READ_PROTOCOL,
  activateBinding,
  encodeBindingRecord,
  gitReadRegistryDir,
  newBindingToken,
  resolveBinding,
  resolveRegisteredBinding,
  tokenKey,
} from '../../src/home/lib/runner/git-binding.mjs';

export const NOW = new Date('2026-12-06T20:00:00.000Z');
export const EXPIRES = '2026-12-06T21:00:00.000Z';
const ABSOLUTE_ROOT = path.parse(process.cwd()).root;
export const WORKER = { pid: process.pid, processStartedAt: NOW.getTime() - 10_000 };
export const IDENTITY = { probe: () => WORKER.processStartedAt, now: NOW.getTime() };
export const REPLACEMENT_START = WORKER.processStartedAt + PROCESS_START_TOLERANCE_MS + 1;

export function fields(overrides = {}) {
  return {
    protocolVersion: GIT_READ_PROTOCOL,
    launchId: 'launch-1',
    homeId: 'home-1',
    superproject: path.join(ABSOLUTE_ROOT, 'worktree'),
    role: 'codex-review',
    phase: 'révision',
    grant: {
      paths: { kind: 'listed', list: ['src/évidence.mjs', 'docs'] },
      operations: ['status', 'diff-base', 'log'],
      target: { kind: 'base', commit: 'a'.repeat(40) },
      history: { maxCount: 20 },
    },
    expiresAt: EXPIRES,
    ...overrides,
  };
}

export function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function fixture(overrides) {
  const root = makeTempTree('git-binding-');
  const stateDir = path.join(root, 'state');
  const registryDir = gitReadRegistryDir(stateDir);
  const runDir = path.join(root, 'run');
  const recordFile = path.join(runDir, 'git-binding.json');
  const token = newBindingToken();
  const registrationFile = path.join(registryDir, `${tokenKey(token)}.json`);
  const record = fields(overrides);
  const launchFile = path.join(registryDir, `launch-${hash(record.launchId)}.json`);
  const { bytes, digest } = encodeBindingRecord(record);
  const activation = { stateDir, token, runDir, recordFile, digest, launchId: record.launchId,
    expiresAt: record.expiresAt, worker: WORKER };

  fs.mkdirSync(runDir);
  fs.writeFileSync(path.join(runDir, 'status.json'), JSON.stringify({ state: 'running', pid: process.pid }), 'utf8');
  fs.writeFileSync(recordFile, bytes);
  await activateBinding(activation);
  return { root, stateDir, registryDir, token, runDir, recordFile, registrationFile, launchFile, record, digest, activation };
}

export function readIndex(f) {
  return readJsonFileSync(f.registrationFile);
}

export function changeIndex(f, changes) {
  fs.writeFileSync(f.registrationFile, JSON.stringify({ ...readIndex(f), ...changes }), 'utf8');
}

export function resolve(f, overrides = {}) {
  return resolveBinding({ stateDir: f.stateDir, token: f.token, expectedHomeId: 'home-1', now: NOW,
    identity: IDENTITY, ...overrides });
}

export function assertResolution(f, expected, overrides) {
  assert.deepEqual(resolve(f, overrides), expected, 'bearer lookup');
  assert.deepEqual(resolveRegisteredBinding({
    stateDir: f.stateDir, registryDir: f.registryDir, registration: readIndex(f),
    expectedHomeId: 'home-1', now: NOW, identity: IDENTITY, ...overrides,
  }), expected, 'registered lookup');
}

export function refused(reason) {
  return { ok: false, outcome: 'git-evidence-unavailable', reason };
}
