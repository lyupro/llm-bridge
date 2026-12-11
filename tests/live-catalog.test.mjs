/** Verifies the OW-116 version 1 catalog format and its fixed discovery I/O. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readLiveCatalog } from '../src/home/lib/live-catalog.mjs';
import { makeTempTree } from './temp-tree.mjs';

const ACTIVATION = '.live-catalog-activation.json';
const SNAPSHOT = '.live-catalog.json';
const GENERATION = 'cutover-1';

// Pin the on-disk encoding independently of the reader so S3 can publish compatible snapshots.
const EMPTY = {
  schema: 1,
  generation: GENERATION,
  checksum: '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
  entries: [],
};
const CANDIDATES = {
  ...EMPTY,
  checksum: 'ca87ed0706a4dffb71246875c3995558cb83678b4d599b48d077a5c4c3f49834',
  entries: [
    { registrationIdentity: 'registration-v1', locator: 'zeta/first' },
    { locator: 'demo/second', registrationIdentity: null },
    { locator: 'demo/third' },
  ],
};

function writeJson(root, file, value) {
  fs.writeFileSync(path.join(root, file), JSON.stringify(value, null, 2), 'utf8');
}

function managedRoot() {
  const root = makeTempTree('live-catalog-');
  writeJson(root, ACTIVATION, { mode: 'catalog', generation: GENERATION });
  return root;
}

function withChecksum(entries) {
  const pairs = entries.map(({ locator, registrationIdentity }) => [locator, registrationIdentity ?? null]);
  return { ...EMPTY, checksum: createHash('sha256').update(JSON.stringify(pairs), 'utf8').digest('hex'), entries };
}

test('a snapshot alone does not activate the catalog', () => {
  const root = makeTempTree('live-catalog-inactive-');
  writeJson(root, SNAPSHOT, CANDIDATES);
  const result = readLiveCatalog(root);
  assert.deepEqual(result, { coverage: 'legacy' });
  assert.ok(Object.isFrozen(result));
});

test('explicit legacy mode ignores even a malformed snapshot', () => {
  const root = makeTempTree('live-catalog-legacy-');
  writeJson(root, ACTIVATION, { mode: 'legacy', generation: GENERATION });
  fs.writeFileSync(path.join(root, SNAPSHOT), '{ broken', 'utf8');
  assert.deepEqual(readLiveCatalog(root), { coverage: 'legacy' });
});

test('a valid empty snapshot of the activated generation is idle', () => {
  const root = managedRoot();
  writeJson(root, SNAPSHOT, EMPTY);
  const result = readLiveCatalog(root);
  assert.deepEqual(result, { coverage: 'idle', generation: GENERATION });
  assert.ok(Object.isFrozen(result));
});

test('the v1 reader returns frozen candidates in snapshot order with optional identities', () => {
  const root = managedRoot();
  fs.writeFileSync(path.join(root, SNAPSHOT), '\uFEFF' + JSON.stringify(CANDIDATES, null, 2), 'utf8');
  const result = readLiveCatalog(root);
  assert.deepEqual(result, { coverage: 'candidates', generation: GENERATION, entries: CANDIDATES.entries });
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.entries));
  assert.ok(result.entries.every(Object.isFrozen));
});

test('catalog mode without a snapshot has unknown coverage', () => {
  const result = readLiveCatalog(managedRoot());
  assert.deepEqual(result, { coverage: 'unknown', reason: 'catalog snapshot is missing' });
  assert.ok(Object.isFrozen(result));
});

for (const file of [ACTIVATION, SNAPSHOT]) {
  test(`an unreadable ${file} has unknown coverage`, () => {
    const root = file === SNAPSHOT ? managedRoot() : makeTempTree('live-catalog-unreadable-');
    fs.mkdirSync(path.join(root, file));
    const result = readLiveCatalog(root);
    assert.equal(result.coverage, 'unknown');
    assert.match(result.reason, /catalog (snapshot|activation record) is unreadable/);
  });

  test(`malformed JSON in ${file} has unknown coverage`, () => {
    const root = managedRoot();
    fs.writeFileSync(path.join(root, file), '{ broken', 'utf8');
    const result = readLiveCatalog(root);
    assert.equal(result.coverage, 'unknown');
    assert.match(result.reason, /catalog (snapshot|activation record) is malformed JSON/);
  });
}

for (const [label, activation] of [
  ['unknown activation mode', { mode: 'auto', generation: GENERATION }],
  ['generation missing in catalog mode', { mode: 'catalog' }],
]) {
  test(label + ' gives unknown coverage', () => {
    const root = makeTempTree('live-catalog-activation-');
    writeJson(root, ACTIVATION, activation);
    writeJson(root, SNAPSHOT, EMPTY);
    assert.deepEqual(readLiveCatalog(root), { coverage: 'unknown', reason: 'catalog activation record is malformed' });
  });
}

for (const [label, snapshot, reason] of [
  ['unsupported schema', { ...EMPTY, schema: 2 }, 'unsupported catalog schema'],
  ['missing generation', { ...EMPTY, generation: undefined }, 'catalog snapshot is malformed'],
  ['invalid entries field', { ...EMPTY, entries: {} }, 'catalog snapshot is malformed'],
  ['missing checksum', { ...EMPTY, checksum: undefined }, 'catalog snapshot is malformed'],
  ['old empty snapshot', { ...EMPTY, generation: 'previous-cutover' }, 'catalog generation mismatch'],
  ['removed entry', { ...CANDIDATES, entries: CANDIDATES.entries.slice(1) }, 'catalog checksum mismatch'],
  ['invalid entry', { ...EMPTY, entries: [null] }, 'catalog entry 1 is malformed'],
  ['invalid identity', withChecksum([{ locator: 'demo/run', registrationIdentity: false }]),
    'catalog entry 1 has an invalid registration identity'],
]) {
  test(label + ' gives unknown coverage', () => {
    const root = managedRoot();
    writeJson(root, SNAPSHOT, snapshot);
    assert.deepEqual(readLiveCatalog(root), { coverage: 'unknown', reason });
  });
}

test('a valid checksum cannot authorize invalid or escaping project/run locators', () => {
  const root = managedRoot();
  for (const locator of ['../run', 'project/..', 'project/.. ', 'project/.', '/project/run',
    'C:/run', 'C:project/run', '\\\\server\\share\\run', 'project\\run', 'project//run', 'project/run/extra',
    'project/run\u0000']) {
    writeJson(root, SNAPSHOT, withChecksum([{ locator }]));
    assert.deepEqual(readLiveCatalog(root), {
      coverage: 'unknown', reason: 'catalog entry 1 has an invalid project/run locator',
    }, JSON.stringify(locator));
  }
});

test('a valid checksum cannot authorize duplicate locators', () => {
  const root = managedRoot();
  writeJson(root, SNAPSHOT, withChecksum([
    { locator: 'demo/run' },
    { locator: 'demo/run', registrationIdentity: null },
  ]));
  assert.deepEqual(readLiveCatalog(root), {
    coverage: 'unknown', reason: 'catalog entry 2 has a duplicate locator: demo/run',
  });
});

test('the v1 ceiling admits 1,024 entries and refuses overflow without truncation', () => {
  const root = managedRoot();
  const entries = Array.from({ length: 1_024 }, (_, index) => ({ locator: `project/run-${index}` }));
  writeJson(root, SNAPSHOT, withChecksum(entries));
  const atLimit = readLiveCatalog(root);
  assert.equal(atLimit.coverage, 'candidates');
  assert.equal(atLimit.entries.length, 1_024);
  writeJson(root, SNAPSHOT, withChecksum([...entries, { locator: 'project/overflow' }]));
  assert.deepEqual(readLiveCatalog(root), {
    coverage: 'unknown', reason: 'catalog entry limit exceeded (maximum 1024)',
  });
});

test('catalog mode reads the same two files with zero and with 2,000 closed run folders', (t) => {
  const empty = managedRoot();
  const withHistory = managedRoot();
  for (const root of [empty, withHistory]) writeJson(root, SNAPSHOT, EMPTY);
  for (let index = 0; index < 2_000; index += 1) {
    const dir = path.join(withHistory, `project-${index % 20}`, `run-${index}`);
    fs.mkdirSync(dir, { recursive: true });
    writeJson(dir, 'status.json', { state: 'done' });
  }
  const operations = [];
  for (const method of ['readFileSync', 'readdirSync', 'opendirSync', 'statSync', 'lstatSync', 'existsSync', 'realpathSync']) {
    const original = fs[method];
    t.mock.method(fs, method, (target, ...args) => {
      operations.push([method, target]);
      return original.call(fs, target, ...args);
    });
  }
  for (const root of [empty, withHistory]) {
    operations.length = 0;
    assert.deepEqual(readLiveCatalog(root), { coverage: 'idle', generation: GENERATION });
    assert.deepEqual(operations, [
      ['readFileSync', path.join(root, ACTIVATION)],
      ['readFileSync', path.join(root, SNAPSHOT)],
    ]);
  }
});
