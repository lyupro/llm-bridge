/** Guards OW-116 D3 reconciliation and its enrollment publication boundary. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { heartbeatPath } from '../src/home/lib/heartbeat.mjs';
import { readJsonFileSync } from '../src/home/lib/json-file.mjs';
import { applyLiveCatalogChange } from '../src/home/lib/live-catalog-publish.mjs';
import { terminalLocators } from '../src/home/lib/live-catalog-reconcile.mjs';
import { catalogChecksum, MAX_ENTRIES, readLiveCatalog, SCHEMA, SNAPSHOT_FILE, validateLiveCatalogSnapshot } from '../src/home/lib/live-catalog.mjs';
import { RUN_ID_SOURCE } from '../src/home/lib/meta/run-attempt-id.mjs';
import { newRunId, publishRunId, RUN_ID_FILE, RUN_ID_VERSION } from '../src/home/lib/runner/run-id.mjs';
import { makeTempTree } from './temp-tree.mjs';

const ACTIVATION_FILE = '.live-catalog-activation.json';
const STATUS_FILE = 'status.json';
const GENERATION = 'reconcile-test';
const RECONCILE = { kind: 'reconcile' };

function entry(name) {
  return { locator: `demo/2026-12-11_152019.rid1_${name}`, registrationIdentity: newRunId() };
}

function writeJson(dir, name, value) {
  fs.writeFileSync(path.join(dir, name), JSON.stringify(value), 'utf8');
}

function snapshot(entries) {
  return { schema: SCHEMA, generation: GENERATION, checksum: catalogChecksum(entries), entries };
}

function managedRoot(entries) {
  const root = makeTempTree('live-catalog-reconcile-');
  writeJson(root, ACTIVATION_FILE, { mode: 'catalog', generation: GENERATION });
  writeJson(root, SNAPSHOT_FILE, snapshot(entries));
  return root;
}

function runFolder(root, { locator }, status) {
  const dir = path.join(root, locator);
  fs.mkdirSync(dir, { recursive: true });
  if (status !== undefined) writeJson(dir, STATUS_FILE, status);
  return dir;
}

function catalogFile(root) {
  return path.join(root, SNAPSHOT_FILE);
}

for (const state of ['finished', 'failed', 'aborted_pre_start', 'abandoned']) {
  test(`reconcile withdraws a matching recorded ${state} attempt`, async () => {
    const candidate = entry(state);
    const root = managedRoot([candidate]);
    const dir = runFolder(root, candidate, { state });
    publishRunId(dir, candidate.registrationIdentity);

    assert.deepEqual(await applyLiveCatalogChange(root, RECONCILE), {
      applied: true, changed: true, withdrawn: [candidate.locator],
    });
    assert.deepEqual(readLiveCatalog(root), { coverage: 'idle', generation: GENERATION });
    assert.deepEqual(readJsonFileSync(path.join(dir, STATUS_FILE)), { state });
    assert.equal(readJsonFileSync(path.join(dir, RUN_ID_FILE)).runId, candidate.registrationIdentity);
    assert.deepEqual(await applyLiveCatalogChange(root, RECONCILE), {
      applied: true, changed: false, withdrawn: [],
    });
  });
}

test('reconcile retains missing folders, non-directory paths, and uncertain ID or status records', async () => {
  const missingFolder = entry('missing-folder');
  const nonDirectory = entry('file-instead-of-folder');
  const noId = entry('missing-id');
  const unreadableId = entry('unreadable-id');
  const invalidId = entry('invalid-id');
  const legacy = { locator: 'demo/2026-12-11_152019_legacy', registrationIdentity: newRunId() };
  const nullId = { ...entry('null-id'), registrationIdentity: null };
  const omittedId = { locator: entry('omitted-id').locator };
  const noStatus = entry('missing-status');
  const unreadableStatus = entry('unreadable-status');
  const malformedStatus = entry('malformed-status');
  const unknownStatus = entry('unknown-state');
  const entries = [missingFolder, nonDirectory, noId, unreadableId, invalidId, legacy, nullId, omittedId,
    noStatus, unreadableStatus, malformedStatus, unknownStatus];
  const root = managedRoot(entries);
  const finished = { state: 'finished' };
  runFolder(root, noId, finished);
  writeJson(root, nonDirectory.locator, finished);
  fs.mkdirSync(path.join(runFolder(root, unreadableId, finished), RUN_ID_FILE));
  writeJson(runFolder(root, invalidId, finished), RUN_ID_FILE, { version: RUN_ID_VERSION, runId: 'invalid' });
  runFolder(root, legacy, finished);
  for (const candidate of [nullId, omittedId]) publishRunId(runFolder(root, candidate, finished), newRunId());
  for (const candidate of [noStatus, unreadableStatus, malformedStatus, unknownStatus]) {
    publishRunId(runFolder(root, candidate), candidate.registrationIdentity);
  }
  fs.mkdirSync(path.join(root, unreadableStatus.locator, STATUS_FILE));
  fs.writeFileSync(path.join(root, malformedStatus.locator, STATUS_FILE), '{', 'utf8');
  writeJson(path.join(root, unknownStatus.locator), STATUS_FILE, { state: 'future_terminal_state' });
  const before = fs.readFileSync(catalogFile(root));

  assert.deepEqual(await applyLiveCatalogChange(root, RECONCILE), { applied: true, changed: false, withdrawn: [] });
  assert.deepEqual(fs.readFileSync(catalogFile(root)), before);
  assert.deepEqual(readLiveCatalog(root).entries, entries);
});

test('decision requires a recorded ID even when an injected legacy ID matches', () => {
  const candidate = entry('legacy-id-match');
  const root = managedRoot([candidate]);
  const validated = validateLiveCatalogSnapshot(snapshot([candidate]), GENERATION);
  const calls = [];

  assert.deepEqual(terminalLocators(root, validated, {
    readAttemptId(args) {
      calls.push(args);
      return { runId: candidate.registrationIdentity, source: RUN_ID_SOURCE.LEGACY };
    },
    readStatus(file) {
      calls.push(file);
      return { state: 'finished' };
    },
  }), []);
  assert.deepEqual(calls, [{
    runDir: path.join(root, candidate.locator),
    names: { projectName: 'demo', runName: path.basename(candidate.locator) },
  }]);
});

test('decision requires both evidence readers', () => {
  const root = managedRoot([]);
  const validated = validateLiveCatalogSnapshot(snapshot([]), GENERATION);
  assert.throws(() => terminalLocators(root, validated, {}), {
    name: 'TypeError', message: 'Catalog reconciliation requires an attempt ID reader and a status reader',
  });
});

test('reconcile retains a terminal folder whose run ID changed after enrollment', async () => {
  const candidate = entry('replacement');
  const root = managedRoot([]);
  const dir = runFolder(root, candidate, { state: 'running' });
  publishRunId(dir, candidate.registrationIdentity);
  await applyLiveCatalogChange(root, { kind: 'enroll', ...candidate });
  writeJson(dir, RUN_ID_FILE, { version: RUN_ID_VERSION, runId: newRunId() });
  writeJson(dir, STATUS_FILE, { state: 'finished' });

  assert.deepEqual(await applyLiveCatalogChange(root, RECONCILE), { applied: true, changed: false, withdrawn: [] });
  assert.deepEqual(readLiveCatalog(root).entries, [candidate]);
});

test('reconcile retains running with a stale heartbeat and never probes liveness', async (t) => {
  const candidate = entry('possibly-dead');
  const root = managedRoot([candidate]);
  const pid = 2_147_483_647;
  const dir = runFolder(root, candidate, { state: 'running', pid });
  publishRunId(dir, candidate.registrationIdentity);
  const heartbeat = heartbeatPath(dir);
  const stale = new Date('2020-01-01T00:00:00.000Z');
  fs.writeFileSync(heartbeat, '', 'utf8');
  fs.utimesSync(heartbeat, stale, stale);

  const stat = t.mock.method(fs, 'statSync');
  const kill = t.mock.method(process, 'kill');
  assert.deepEqual(await applyLiveCatalogChange(root, RECONCILE), { applied: true, changed: false, withdrawn: [] });
  assert.ok(stat.mock.calls.every(({ arguments: [file] }) => file !== heartbeat));
  assert.ok(kill.mock.calls.every(({ arguments: [target] }) => target !== pid));
  assert.deepEqual(readLiveCatalog(root).entries, [candidate]);
});

test('a generation change while waiting for the root lock prevents reconciliation and enrollment', async (t) => {
  const candidate = entry('previous-generation');
  const root = managedRoot([candidate]);
  const dir = runFolder(root, candidate, { state: 'finished' });
  publishRunId(dir, candidate.registrationIdentity);
  const before = fs.readFileSync(catalogFile(root));
  const readFile = t.mock.method(fs, 'readFileSync');
  const release = t.mock.fn(async () => {});

  assert.deepEqual(await applyLiveCatalogChange(root, { kind: 'enroll', ...entry('unused') }, {
    acquireLock: async () => {
      writeJson(root, ACTIVATION_FILE, { mode: 'catalog', generation: 'next-cutover' });
      return { held: true, release };
    },
  }), { applied: false, coverage: 'unknown', reason: 'catalog generation mismatch' });
  assert.equal(release.mock.callCount(), 1);
  assert.ok(readFile.mock.calls.every(({ arguments: [file] }) => typeof file !== 'string' || !file.startsWith(dir)));
  assert.deepEqual(fs.readFileSync(catalogFile(root)), before);
});

test('enrollment at the ceiling withdraws proven terminal evidence and publishes every other pair once', async (t) => {
  const entries = Array.from({ length: MAX_ENTRIES }, (_, index) => entry(`at-capacity-${index}`));
  const candidateIndex = Math.floor(MAX_ENTRIES / 2);
  const candidate = entries[candidateIndex];
  const root = managedRoot(entries);
  publishRunId(runFolder(root, candidate, { state: 'finished' }), candidate.registrationIdentity);
  const newEntry = entry('new-enrollment');
  const rename = t.mock.method(fs, 'renameSync');

  assert.deepEqual(await applyLiveCatalogChange(root, { kind: 'enroll', ...newEntry }), {
    applied: true, changed: true, withdrawn: [candidate.locator],
  });
  assert.equal(rename.mock.calls.filter(({ arguments: [, file] }) => file === catalogFile(root)).length, 1);
  assert.deepEqual(readLiveCatalog(root).entries, [
    ...entries.slice(0, candidateIndex), ...entries.slice(candidateIndex + 1), newEntry,
  ]);
});

test('an identical enrollment still publishes all terminal withdrawals while holding the root lock', async (t) => {
  const [first, live, second] = ['first', 'live', 'second'].map(entry);
  const root = managedRoot([first, live, second]);
  const dirs = [first, second].map((candidate) => {
    const dir = runFolder(root, candidate, { state: 'finished' });
    publishRunId(dir, candidate.registrationIdentity);
    return dir;
  });
  const readFile = fs.readFileSync;
  const rename = fs.renameSync;
  const evidenceLocks = [];
  const publicationLocks = [];
  let held = false;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (typeof file === 'string' && dirs.includes(path.dirname(file))) evidenceLocks.push(held);
    return readFile(file, ...args);
  });
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === catalogFile(root)) publicationLocks.push(held);
    return rename(from, to);
  });

  assert.deepEqual(await applyLiveCatalogChange(root, { kind: 'enroll', ...live }, {
    acquireLock: async () => {
      held = true;
      return { held, release: async () => { held = false; } };
    },
  }), { applied: true, changed: true, withdrawn: [first.locator, second.locator] });
  assert.deepEqual(evidenceLocks, [true, true, true, true]);
  assert.deepEqual(publicationLocks, [true]);
  assert.equal(held, false);
  assert.deepEqual(readLiveCatalog(root).entries, [live]);
});

test('enrollment still refuses a full catalog containing only live or uncertain attempts', async (t) => {
  const entries = Array.from({ length: MAX_ENTRIES }, (_, index) => entry(`retained-${index}`));
  const [live, uncertain] = entries;
  const root = managedRoot(entries);
  publishRunId(runFolder(root, live, { state: 'running' }), live.registrationIdentity);
  publishRunId(runFolder(root, uncertain, { state: 'finished' }), newRunId());
  const before = fs.readFileSync(catalogFile(root));
  const rename = t.mock.method(fs, 'renameSync');

  await assert.rejects(applyLiveCatalogChange(root, { kind: 'enroll', ...entry('refused') }), {
    message: `Catalog entry limit exceeded (maximum ${MAX_ENTRIES})`,
  });
  assert.ok(rename.mock.calls.every(({ arguments: [, file] }) => file !== catalogFile(root)));
  assert.deepEqual(fs.readFileSync(catalogFile(root)), before);
});
