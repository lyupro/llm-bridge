/** Guards OW-116 S3c enrollment before either registrar publishes running. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readJsonFileSync } from '../../src/home/lib/json-file.mjs';
import { catalogChecksum, MAX_ENTRIES, SCHEMA, SNAPSHOT_FILE } from '../../src/home/lib/live-catalog.mjs';
import { RUN_REGISTRATION_FILE } from '../../src/home/lib/meta/run-registration-record.mjs';
import { makeRunDir } from '../../src/home/lib/runner/run-dir.mjs';
import { isRunId, markRunDirPath, newRunId, RUN_ID_FILE } from '../../src/home/lib/runner/run-id.mjs';
import { registerAttempt } from '../../src/home/lib/runner/run-registration.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const ACTIVATION_FILE = '.live-catalog-activation.json';
const GENERATION = 'registration-test';
const STATUS_FILE = 'status.json';

function fixture(t, marking, { collide = false } = {}) {
  const tree = makeTempTree('run-registration-catalog-');
  t.after(() => removeTempTree(tree));
  const root = path.join(tree, 'runs');
  const projectDir = path.join(root, 'fixture');
  const repoRoot = path.join(tree, 'repo');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(repoRoot);
  const unmarked = path.join(projectDir, '2026-12-11_152019_fixture');
  const proposed = marking ? markRunDirPath(unmarked) : unmarked;
  if (collide) assert.equal(makeRunDir(proposed), proposed);
  const runDir = makeRunDir(proposed);
  const locator = `fixture/${path.basename(runDir)}`;
  return {
    root, proposed, locator,
    input: {
      marking, runDir, repoRoot,
      status: { state: 'running', repo: repoRoot, agent: 'codex-build' },
      registration: {
        orderId: 'fixture', phase: null, agent: 'codex-build',
        requestedModel: 'fixture-model', requestedModelSource: 'config',
      },
      owner: { pid: process.pid, processStartedAt: Date.now() - process.uptime() * 1_000 },
    },
  };
}

function activate(root, entries, checksum = catalogChecksum(entries)) {
  fs.writeFileSync(path.join(root, ACTIVATION_FILE), JSON.stringify({ mode: 'catalog', generation: GENERATION }), 'utf8');
  const snapshot = { schema: SCHEMA, generation: GENERATION, checksum, entries };
  fs.writeFileSync(path.join(root, SNAPSHOT_FILE), JSON.stringify(snapshot), 'utf8');
  return snapshot;
}

function assertPublishedId({ runDir }, runId) {
  assert.ok(isRunId(runId));
  assert.equal(readJsonFileSync(path.join(runDir, RUN_ID_FILE)).runId, runId);
  assert.equal(readJsonFileSync(path.join(runDir, STATUS_FILE)).state, 'running');
}

async function assertEnrolledBeforeRunning(t, { root, input, locator }) {
  const snapshotPath = path.join(root, SNAPSHOT_FILE);
  const statusPath = path.join(input.runDir, STATUS_FILE);
  const rename = fs.renameSync;
  const snapshotsAtRunning = [];
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === statusPath && readJsonFileSync(from).state === 'running') {
      snapshotsAtRunning.push(readJsonFileSync(snapshotPath));
    }
    rename(from, to);
  });

  const result = await registerAttempt(input);
  assertPublishedId(input, result.runId);
  const entries = [{ locator, registrationIdentity: result.runId }];
  const expected = { schema: SCHEMA, generation: GENERATION, checksum: catalogChecksum(entries), entries };
  assert.deepEqual(snapshotsAtRunning, [expected]);
  assert.deepEqual(readJsonFileSync(snapshotPath), expected);
  return result;
}

for (const marking of [false, true]) {
  const branch = marking ? 'marked' : 'unmarked';

  test(`registers the ${branch} attempt without catalog files on a legacy root`, async (t) => {
    const { root, input } = fixture(t, marking);
    const result = await registerAttempt({
      ...input, acquireCatalogLock: () => assert.fail('legacy registration requested the catalog lock'),
    });
    assertPublishedId(input, result.runId);
    assert.deepEqual(fs.readdirSync(root), ['fixture']);
  });

  test(`enrolls the ${branch} UUID before publishing running on an active root`, async (t) => {
    const attempt = fixture(t, marking);
    activate(attempt.root, []);
    const result = await assertEnrolledBeforeRunning(t, attempt);
    if (marking) {
      assert.equal(result.marked, true);
      assert.equal(readJsonFileSync(path.join(attempt.input.runDir, RUN_REGISTRATION_FILE)).runId, result.runId);
    }
  });

  test(`refuses the ${branch} attempt before publication when the snapshot is invalid`, async (t) => {
    const { root, input } = fixture(t, marking);
    const snapshot = activate(root, [], '0'.repeat(64));
    await assert.rejects(registerAttempt(input), { code: 'ELIVECATALOG', message: /checksum mismatch/ });
    assert.deepEqual(fs.readdirSync(input.runDir), []);
    assert.deepEqual(readJsonFileSync(path.join(root, SNAPSHOT_FILE)), snapshot);
  });

  test(`refuses the ${branch} attempt before publication when the catalog lock times out`, async (t) => {
    const { root, input } = fixture(t, marking);
    const snapshot = activate(root, []);
    const acquireCatalogLock = t.mock.fn(async () => ({ held: false }));
    await assert.rejects(registerAttempt({ ...input, acquireCatalogLock }), {
      code: 'ELIVECATALOG', message: /Timed out waiting for live catalog root lock/,
    });
    assert.equal(acquireCatalogLock.mock.callCount(), 1);
    assert.deepEqual(fs.readdirSync(input.runDir), []);
    assert.deepEqual(readJsonFileSync(path.join(root, SNAPSHOT_FILE)), snapshot);
  });

  test(`refuses the ${branch} attempt before publication when the locator has a different identity`, async (t) => {
    const { root, locator, input } = fixture(t, marking);
    const snapshot = activate(root, [{ locator, registrationIdentity: newRunId() }]);
    await assert.rejects(registerAttempt(input), /identity/i);
    assert.deepEqual(fs.readdirSync(input.runDir), []);
    assert.deepEqual(readJsonFileSync(path.join(root, SNAPSHOT_FILE)), snapshot);
  });
}

test('enrolls the actual collision-renamed folder and reuses the enrolled UUID in the capability fallback', async (t) => {
  const attempt = fixture(t, true, { collide: true });
  assert.notEqual(attempt.input.runDir, attempt.proposed);
  assert.equal(path.dirname(attempt.input.runDir), path.dirname(attempt.proposed));
  attempt.input.platform = 'freebsd';
  activate(attempt.root, []);
  const result = await assertEnrolledBeforeRunning(t, attempt);
  assert.deepEqual(result, { runId: result.runId, marked: false, reason: 'unsupported-platform' });
  assert.deepEqual(fs.readdirSync(attempt.proposed), []);
});

test('refuses before publication when the active catalog is at its entry ceiling', async (t) => {
  const { root, input } = fixture(t, false);
  const entries = Array.from({ length: MAX_ENTRIES }, (_, index) => ({ locator: `fixture/run-${index}` }));
  const snapshot = activate(root, entries);
  await assert.rejects(registerAttempt(input), /limit|ceiling/i);
  assert.deepEqual(fs.readdirSync(input.runDir), []);
  assert.deepEqual(readJsonFileSync(path.join(root, SNAPSHOT_FILE)), snapshot);
});

test('refuses before publication when the active catalog lock is unsupported', async (t) => {
  const { root, input } = fixture(t, false);
  const snapshot = activate(root, []);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'freebsd' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  await assert.rejects(registerAttempt(input), { code: 'ELIVECATALOG', message: /unsupported on freebsd/ });
  assert.deepEqual(fs.readdirSync(input.runDir), []);
  assert.deepEqual(readJsonFileSync(path.join(root, SNAPSHOT_FILE)), snapshot);
});
