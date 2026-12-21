/** Guards OW-116 D4's installed-home catalog decisions at the prune deletion boundary. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { prune } from '../../cli/prune.mjs';
import { preparePruneLiveCatalog } from '../../cli/prune-live-catalog.mjs';
import { directoryDigest, kernelLockAddress, tryHoldSocket } from '../../src/home/lib/kernel-lock.mjs';
import { ACTIVATION_FILE, catalogChecksum, SNAPSHOT_FILE } from '../../src/home/lib/live-catalog.mjs';
import * as judge from '../../src/home/lib/meta/run-rows.mjs';
import * as retention from '../../src/home/lib/retention.mjs';
import { newRunId, publishRunId } from '../../src/home/lib/runner/run-id.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';
import { honestInstalledFixture } from './doctor-fixtures.mjs';

const PROJECT = 'alpha';
// Reconciliation accepts recorded IDs as terminal proof only in marked run folders.
const RUN = '2026-07-01_090000.rid1_first';
const SIBLING = '2026-07-01_093000.rid1_second';
const LOCATOR = `${PROJECT}/${RUN}`;
const GENERATION = 'prune-fixture';
const TRANSPORT = ['events.jsonl', 'stderr.log'];

function fixture(t, installedHome) {
  const root = makeTempTree('prune-catalog-runs-');
  const homeRoot = installedHome ?? makeTempTree('prune-catalog-home-');
  t.after(() => removeTempTree(root));
  if (!installedHome) {
    t.after(() => removeTempTree(homeRoot));
    fs.mkdirSync(path.join(homeRoot, 'lib'));
  }
  const options = {
    runsRootPath: root, homeRoot, now: Date.parse('2026-08-06T12:00:00.000Z'),
    isTTY: true, prompt: () => true,
    ...(installedHome ? {} : { home: { judge, retention } }),
  };
  return {
    root, options, api: path.join(homeRoot, 'lib', 'live-catalog-api.mjs'),
    activation: path.join(root, ACTIVATION_FILE), snapshot: path.join(root, SNAPSHOT_FILE),
  };
}

async function installedFixture(t) {
  const { host } = await honestInstalledFixture(t);
  return fixture(t, host.brandRoot);
}

function makeRun(root, locator, state) {
  const dir = path.join(root, locator);
  fs.mkdirSync(dir, { recursive: true });
  for (const target of transportTargets(dir)) fs.writeFileSync(target, 'log\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(state ? { state } : {}), 'utf8');
  return dir;
}

function transportTargets(dir) {
  return TRANSPORT.map((name) => path.join(dir, name));
}

function writeSnapshot(tree, entries, checksum = catalogChecksum(entries)) {
  fs.writeFileSync(tree.snapshot, JSON.stringify({ schema: 1, generation: GENERATION, checksum, entries }), 'utf8');
}

function activate(tree, entries) {
  fs.writeFileSync(tree.activation, JSON.stringify({ mode: 'catalog', generation: GENERATION }), 'utf8');
  writeSnapshot(tree, entries);
}

function assertFailed(result, targets, error, removed = []) {
  assert.equal(result.exitCode, 1);
  const payload = JSON.parse(result.output);
  assert.equal(payload.status, 'failed');
  assert.deepEqual(payload.removed, removed);
  assert.equal(payload.bytesFreed, removed.length * Buffer.byteLength('log\n'));
  assert.deepEqual(payload.failed, targets.map((target) => ({ target, error })));
  for (const target of targets) assert.equal(fs.readFileSync(target, 'utf8'), 'log\n');
  for (const target of removed) assert.equal(fs.existsSync(target), false);
}

for (const activation of ['missing', 'legacy']) {
  test(`confirmed prune deletes with ${activation} activation and no home catalog module or lock`, async (t) => {
    const tree = fixture(t);
    const dir = makeRun(tree.root, LOCATOR);
    if (activation === 'legacy') fs.writeFileSync(tree.activation, '{"mode":"legacy"}', 'utf8');
    const createServer = t.mock.method(net, 'createServer');

    const result = await prune([PROJECT, RUN, '--purge', '-f'], tree.options);

    assert.equal(result.exitCode, 0, result.output);
    assert.equal(fs.existsSync(dir), false);
    assert.equal(fs.existsSync(tree.api), false);
    assert.equal(createServer.mock.callCount(), 0);
  });
}

test('confirmed prune withdraws a finished listed run before purging its evidence', async (t) => {
  const tree = await installedFixture(t);
  const dir = makeRun(tree.root, LOCATOR, 'finished');
  const registrationIdentity = newRunId();
  publishRunId(dir, registrationIdentity);
  activate(tree, [{ locator: LOCATOR, registrationIdentity }]);
  const before = fs.readFileSync(tree.snapshot);
  tree.options.prompt = () => {
    assert.deepEqual(fs.readFileSync(tree.snapshot), before);
    return true;
  };

  const result = await prune([PROJECT, RUN, '--purge', '-f'], tree.options);

  assert.equal(result.exitCode, 0, result.output);
  assert.deepEqual(JSON.parse(fs.readFileSync(tree.snapshot, 'utf8')).entries, []);
  assert.equal(fs.existsSync(dir), false);
});

test('a listed run without terminal proof stays intact and a different project can prune the same run name', async (t) => {
  const tree = await installedFixture(t);
  const dir = makeRun(tree.root, LOCATOR);
  const other = makeRun(tree.root, `beta/${RUN}`);
  activate(tree, [{ locator: LOCATOR }]);

  const result = await prune(['--all-projects', '--older-than', '1d', '-f', '--json'], tree.options);

  assertFailed(result, transportTargets(dir), `live catalog still lists "${LOCATOR}"; nothing deleted`,
    transportTargets(other));
  assert.equal(fs.readFileSync(path.join(dir, 'status.json'), 'utf8'), '{}');
});

test('prune compares live catalog locators using platform case rules', async (t) => {
  const tree = await installedFixture(t);
  const dir = makeRun(tree.root, LOCATOR);
  const catalogLocator = LOCATOR.toUpperCase();
  activate(tree, [{ locator: catalogLocator }]);

  const result = await prune([PROJECT, RUN, '-f', '--json'], tree.options);

  if (process.platform === 'win32') {
    assertFailed(result, transportTargets(dir), `live catalog still lists "${catalogLocator}"; nothing deleted`);
  } else {
    assert.equal(result.exitCode, 0, result.output);
    assert.deepEqual(JSON.parse(result.output).removed, transportTargets(dir));
  }
});

test('a live catalog lock timeout fails every target in the plan', async (t) => {
  const tree = await installedFixture(t);
  const first = makeRun(tree.root, LOCATOR);
  const second = makeRun(tree.root, `${PROJECT}/${SIBLING}`);
  activate(tree, []);
  const release = await tryHoldSocket(kernelLockAddress('live-catalog', directoryDigest(tree.root)));
  assert.equal(typeof release, 'function');
  try {
    const result = await prune([PROJECT, '--older-than', '1d', '-f', '--json'], tree.options);

    assertFailed(result, [...transportTargets(first), ...transportTargets(second)],
      'live catalog reconciliation did not complete (Timed out waiting for live catalog root lock); nothing deleted');
  } finally {
    await release();
  }
});

test('confirmed prune refuses unknown coverage from a damaged catalog snapshot', async (t) => {
  const tree = await installedFixture(t);
  const dir = makeRun(tree.root, LOCATOR);
  activate(tree, []);
  writeSnapshot(tree, [], '0'.repeat(64));

  const result = await prune([PROJECT, RUN, '-f', '--json'], tree.options);

  assertFailed(result, transportTargets(dir), 'live catalog coverage is unknown (catalog checksum mismatch); nothing deleted');
});

test('confirmed prune preserves the installed-home update instruction for a mismatched protocol', async (t) => {
  const tree = fixture(t);
  const dir = makeRun(tree.root, LOCATOR);
  activate(tree, []);
  fs.writeFileSync(tree.api, 'export const LIVE_CATALOG_PROTOCOL = 2;\n', 'utf8');
  const error = `llm-bridge prune: cannot load the live catalog API in ${tree.options.homeRoot}. `
    + 'LIVE_CATALOG_PROTOCOL must be 1. Run llm-bridge update.';

  const result = await prune([PROJECT, RUN, '-f'], tree.options);

  assert.equal(result.exitCode, 1);
  assert.equal(result.output, ['Prune failed.', 'Removed: nothing.', 'Space freed: 0 B.', 'Failed:',
    ...transportTargets(dir).map((target) => `  ${target}: ${error}`)].join('\n'));
  assertFailed(await prune([PROJECT, RUN, '-f', '--json'], tree.options), transportTargets(dir), error);
});

test('confirmed prune fails closed when the active home has no live catalog module', async (t) => {
  const tree = fixture(t);
  const dir = makeRun(tree.root, LOCATOR);
  activate(tree, []);

  const result = await prune([PROJECT, RUN, '-f', '--json'], tree.options);

  const error = JSON.parse(result.output).failed[0].error;
  assert.ok(error.startsWith(`llm-bridge prune: cannot load the live catalog API in ${tree.options.homeRoot}. `));
  assert.match(error, /Cannot find module .* Run llm-bridge update\.$/);
  assertFailed(result, transportTargets(dir), error);
});

test('prune rechecks a run added to the catalog between the first and second actions', async (t) => {
  const tree = await installedFixture(t);
  const first = makeRun(tree.root, LOCATOR, 'finished');
  const secondLocator = `${PROJECT}/${SIBLING}`;
  const second = makeRun(tree.root, secondLocator);
  const registrationIdentity = newRunId();
  const secondIdentity = newRunId();
  publishRunId(first, registrationIdentity);
  publishRunId(second, secondIdentity);
  activate(tree, [{ locator: LOCATOR, registrationIdentity }]);
  const [firstTarget] = transportTargets(first);
  const { rmSync } = fs;
  let entriesAtFirstDeletion;
  t.mock.method(fs, 'rmSync', (target, options) => {
    rmSync(target, options);
    if (target === firstTarget) {
      entriesAtFirstDeletion = JSON.parse(fs.readFileSync(tree.snapshot, 'utf8')).entries;
      writeSnapshot(tree, [{ locator: secondLocator, registrationIdentity: secondIdentity }]);
    }
  });

  const result = await prune([PROJECT, '--older-than', '1d', '-f', '--json'], tree.options);

  assert.deepEqual(entriesAtFirstDeletion, []);
  assertFailed(result, transportTargets(second), `live catalog still lists "${secondLocator}"; nothing deleted`,
    transportTargets(first));
});

for (const [name, status, exitCode, flags, overrides] of [
  ['a dry plan', 'plan', 0, [], {}],
  ['a declined confirmation', 'cancelled', 1, ['-f'], { prompt: () => false }],
  ['a failed confirmation', 'error', 1, ['-f'], { prompt: () => { throw new Error('test prompt failed'); } }],
  ['a refusal without a TTY', 'refused', 1, ['-f'], { isTTY: false }],
  ['an empty plan', 'completed', 0, ['-f', '--older-than', '2026-06-01'], {}],
]) {
  test(`${name} leaves catalog bytes untouched and never loads the API`, async (t) => {
    const tree = fixture(t);
    const dir = makeRun(tree.root, LOCATOR, 'finished');
    const registrationIdentity = newRunId();
    publishRunId(dir, registrationIdentity);
    activate(tree, [{ locator: LOCATOR, registrationIdentity }]);
    const before = fs.readFileSync(tree.snapshot);
    const loaded = path.join(tree.options.homeRoot, 'loaded');
    fs.writeFileSync(tree.api, 'import fs from "node:fs";\n'
      + `fs.writeFileSync(${JSON.stringify(loaded)}, "loaded", "utf8");\n`, 'utf8');

    const result = await prune([PROJECT, RUN, '--json', ...flags], { ...tree.options, ...overrides });

    assert.equal(result.exitCode, exitCode, result.output);
    assert.equal(JSON.parse(result.output).status, status);
    assert.equal(fs.existsSync(loaded), false);
    assert.deepEqual(fs.readFileSync(tree.snapshot), before);
    for (const target of transportTargets(dir)) assert.equal(fs.readFileSync(target, 'utf8'), 'log\n');
  });
}

test('the live catalog root lock can be acquired at the first deletion', async (t) => {
  const tree = await installedFixture(t);
  const dir = makeRun(tree.root, LOCATOR);
  activate(tree, []);
  const address = kernelLockAddress('live-catalog', directoryDigest(tree.root));
  const [firstTarget] = transportTargets(dir);
  const { rmSync } = fs;
  let probe;
  t.mock.method(fs, 'rmSync', (target, options) => {
    if (target === firstTarget) probe = tryHoldSocket(address);
    return rmSync(target, options);
  });
  t.after(async () => {
    const release = await probe;
    if (typeof release === 'function') await release();
  });

  const result = await prune([PROJECT, RUN, '-f'], tree.options);

  assert.equal(result.exitCode, 0, result.output);
  assert.equal(typeof await probe, 'function');
});

test('catalog coverage errors block the current action and a later legacy read allows deletion', async (t) => {
  const tree = fixture(t);
  const first = makeRun(tree.root, LOCATOR);
  const second = makeRun(tree.root, `${PROJECT}/${SIBLING}`);
  activate(tree, []);
  fs.writeFileSync(tree.api, `
export const LIVE_CATALOG_PROTOCOL = 1;
let reconciled = false;
export function reconcileLiveCatalog() {
  if (reconciled) throw new Error('reconciled more than once');
  reconciled = true;
  return { applied: true };
}
let reads = 0;
export function liveCatalogCoverage() {
  if (!reconciled) throw new Error('coverage read before reconciliation');
  if (++reads === 1) throw new Error('test catalog read failed');
  return { coverage: 'legacy' };
}
`, 'utf8');

  const result = await prune([PROJECT, '--older-than', '1d', '-f', '--json'], tree.options);

  assertFailed(result, transportTargets(first), 'live catalog coverage is unknown (test catalog read failed); nothing deleted',
    transportTargets(second));
});

test('one listed member blocks a catalog check for an action covering several runs', async (t) => {
  const tree = await installedFixture(t);
  activate(tree, [{ locator: `${PROJECT}/${SIBLING}` }]);
  const gate = await preparePruneLiveCatalog(tree.root, tree.options.homeRoot);

  assert.equal(gate.checkAction({ kind: 'project', project: PROJECT, runs: [RUN, SIBLING] }),
    `live catalog still lists "${PROJECT}/${SIBLING}"; nothing deleted`);
  assert.equal(gate.checkAction({ kind: 'project', project: PROJECT, runs: [RUN] }), null);
});

test('prune refuses an active catalog when reconciliation observed legacy mode', async (t) => {
  const tree = fixture(t);
  const dir = makeRun(tree.root, LOCATOR);
  activate(tree, []);
  fs.writeFileSync(tree.api, 'export const LIVE_CATALOG_PROTOCOL = 1;\n'
    + 'export const reconcileLiveCatalog = () => ({ applied: false, coverage: "legacy" });\n'
    + 'export const liveCatalogCoverage = () => ({ coverage: "idle" });\n', 'utf8');

  const result = await prune([PROJECT, RUN, '-f', '--json'], tree.options);

  assertFailed(result, transportTargets(dir),
    'live catalog reconciliation did not complete (catalog activation changed); nothing deleted');
});
