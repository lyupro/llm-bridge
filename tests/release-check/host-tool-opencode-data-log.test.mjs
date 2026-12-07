import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { compareDataRoot } from '../../scripts/release-check/host-tool-opencode-data-compare.mjs';
import { snapshotDataRoot } from '../../scripts/release-check/host-tool-opencode-data-snapshot.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const logPath = 'log/opencode.log';
const earlier = 'synthetic original record\n';
const appended = '\ufeffsynthetic café record\nsecond record\n';
const validate = { validateLogSuffix: () => true };
const policy = { sessions: { table: 'session', ids: [] }, children: [], migrationTables: [], allowDatabaseChurn: false };

async function fixture(present = true) {
  const root = makeTempTree('opencode-log-data-');
  const scratchParent = makeTempTree('opencode-log-scratch-');
  const directory = path.join(root, 'log');
  const file = path.join(root, logPath);
  await fs.mkdir(directory);
  if (present) await fs.writeFile(file, earlier, 'utf8');
  return {
    root, scratchParent, directory, file,
    capture: (appendLogs = [logPath]) => snapshotDataRoot(root, { scratchParent, privateTables: [], appendLogs }),
  };
}

function check(result, verdict, ...reasons) {
  assert.equal(result.verdict, verdict);
  assert.deepEqual(result.reasons, reasons);
}

function fixedError(code) {
  return { code, message: code };
}

test('D11 accepts unchanged state and supplies precisely the appended UTF-8 text', async () => {
  const { file, capture } = await fixture();
  const before = await capture();
  const received = [];
  const options = { validateLogSuffix: (...args) => { received.push(args); return true; } };
  const unchanged = compareDataRoot(before, await capture(), policy, options);
  check(unchanged, 'pass');
  assert.equal(unchanged.counts.logBytesAppended, 0);
  assert.deepEqual(received, []);

  await fs.appendFile(file, appended, 'utf8');
  const result = compareDataRoot(before, await capture(), policy, options);
  check(result, 'pass');
  assert.deepEqual(received, [[logPath, appended]]);
  assert.equal(result.counts.logBytesAppended, Buffer.byteLength(appended));
});

test('D11 requires explicit approval for growth and withholds validator errors', async () => {
  const { file, capture } = await fixture();
  const before = await capture();
  await fs.appendFile(file, appended, 'utf8');
  const after = await capture();
  for (const options of [undefined, { validateLogSuffix: true }, { validateLogSuffix: () => false },
    { validateLogSuffix: () => 'truthy' }, { validateLogSuffix: () => { throw new Error(appended); } },
    { validateLogSuffix: async () => { throw new Error(appended); } }]) {
    const result = compareDataRoot(before, after, policy, options);
    check(result, 'fail', 'log-record-unauthorized');
    assert.equal(result.counts.logBytesAppended, 0);
    assert.ok(!inspect(result, { showHidden: true, depth: null }).includes('synthetic café record'));
  }
});

test('invalid UTF-8 in a complete suffix fails before calling the validator', async () => {
  const { file, capture } = await fixture();
  const before = await capture();
  await fs.appendFile(file, Buffer.from([0xc3, 0x28, 0x0a]));
  let called = false;
  const result = compareDataRoot(before, await capture(), policy, { validateLogSuffix: () => {
    called = true;
    return true;
  } });
  check(result, 'fail', 'log-record-unauthorized');
  assert.equal(called, false);
});

const mutations = [
  ['truncation', ({ file }) => fs.truncate(file, 3)],
  ['changed earlier byte at the same size', ({ file }) => fs.writeFile(file, 'X' + earlier.slice(1), 'utf8')],
  ['changed prefix with subsequent growth', ({ file }) => fs.writeFile(file, 'X' + earlier.slice(1) + appended, 'utf8')],
  ['same-content replacement', async ({ file, scratchParent }) => {
    // Keep the original file alive so the filesystem cannot reuse its identity.
    const replacement = path.join(scratchParent, 'replacement.log');
    await fs.writeFile(replacement, earlier, 'utf8');
    await fs.rename(replacement, file);
  }],
  ['deletion', ({ file }) => fs.unlink(file)],
  ['partial final record', ({ file }) => fs.appendFile(file, 'complete\npartial', 'utf8')],
];

for (const [name, mutate] of mutations) {
  test(`D11 rejects ${name}`, async () => {
    const tree = await fixture();
    const before = await tree.capture();
    await mutate(tree);
    check(compareDataRoot(before, await tree.capture(), policy, validate), 'fail', 'log-changed');
  });
}

test('D11 accepts matching absence and rejects creation of an absent declared log', async () => {
  const { file, capture } = await fixture(false);
  const before = await capture();
  check(compareDataRoot(before, await capture(), policy, validate), 'pass');
  await fs.writeFile(file, earlier, 'utf8');
  check(compareDataRoot(before, await capture(), policy, validate), 'fail', 'log-changed');
});

test('append declarations must match and their paths must be unambiguous and relative', async () => {
  const { capture } = await fixture();
  const before = await capture();
  check(compareDataRoot(before, await capture([]), policy, validate), 'inconclusive', 'snapshot-invalid');
  check(compareDataRoot(before, await capture(['other.log']), policy, validate), 'inconclusive', 'snapshot-invalid');
  for (const invalid of [null, logPath, Array(1), [1], [''], ['/absolute'], ['C:/absolute'],
    ['../log'], ['log/./file'], ['log//file'], ['log/'], ['log\\file'], ['bad\0name'], [logPath, logPath],
    ['auth.json'], ['opencode.db']]) {
    await assert.rejects(capture(invalid), fixedError('invalid-append-logs'));
  }
});

test('D11 refuses a hard-linked declared log even when the other name is outside the root', async () => {
  const { file, scratchParent, capture } = await fixture();
  await fs.link(file, path.join(scratchParent, 'alias.log'));
  await assert.rejects(capture(), fixedError('link-refused'));
});

test('D11 refuses a symbolic link at the declared path', async (t) => {
  const { file, scratchParent, capture } = await fixture(false);
  const target = path.join(scratchParent, 'target.log');
  await fs.writeFile(target, earlier, 'utf8');
  try {
    await fs.symlink(target, file, 'file');
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
    t.skip(`Platform refused symbolic link creation (${error.code})`);
    return;
  }
  await assert.rejects(capture(), fixedError('link-refused'));
});

test('D11 refuses a linked parent directory', async (t) => {
  const { root, scratchParent, capture } = await fixture(false);
  await fs.writeFile(path.join(scratchParent, 'opencode.log'), earlier, 'utf8');
  try {
    await fs.symlink(scratchParent, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
    t.skip(`Platform refused directory link creation (${error.code})`);
    return;
  }
  await assert.rejects(capture(['linked/opencode.log']), fixedError('link-refused'));
});

test('D11 refuses a declared reparse entry even when lstat sees a regular file', async (t) => {
  const { directory, file, capture } = await fixture();
  assert.ok((await fs.lstat(file)).isFile());
  const readdir = fs.readdir;
  t.mock.method(fs, 'readdir', (dir, options) => {
    if (dir === directory && options?.withFileTypes) return [{ name: path.basename(file), isSymbolicLink: () => true }];
    return readdir(dir, options);
  });
  await assert.rejects(capture(), fixedError('link-refused'));
});

test('D11 refuses a non-regular declared path and bounds capture at 64 MiB', async () => {
  const nonFile = await fixture(false);
  await fs.mkdir(nonFile.file);
  await assert.rejects(nonFile.capture(), fixedError('unsupported-entry'));

  const { file, capture } = await fixture();
  const cap = 64 * 1024 * 1024;
  await fs.truncate(file, cap);
  const before = await capture();
  assert.equal(before.inventoryEntries.find(({ path }) => path === logPath).size, cap);
  await fs.truncate(file, cap + 1);
  await assert.rejects(capture(), fixedError('append-log-too-large'));
});

test('an undeclared file in the same directory still fails the inventory check', async () => {
  const { directory, file, capture } = await fixture();
  const before = await capture();
  await fs.appendFile(file, appended, 'utf8');
  await fs.writeFile(path.join(directory, 'other.log'), earlier, 'utf8');
  check(compareDataRoot(before, await capture(), policy, validate), 'fail', 'inventory-changed');
});

test('D11 keeps log bytes, digests and identity out of snapshot views and comparison results', async () => {
  const { file, capture } = await fixture();
  const before = await capture();
  await fs.appendFile(file, appended, 'utf8');
  const after = await capture();
  const payloads = [earlier, earlier + appended];
  const privateValues = [earlier.trimEnd(), 'synthetic café record', 'second record',
    ...payloads.map((text) => createHash('sha256').update(text, 'utf8').digest('hex'))];
  for (const [index, snapshot] of [before, after].entries()) {
    assert.deepEqual(snapshot.inventoryEntries.find(({ path }) => path === logPath), {
      path: logPath, type: 'file', size: Buffer.byteLength(payloads[index]),
    });
    assert.deepEqual(snapshot.toSafeSummary(), { files: 1, tables: 0, rowsPerTable: [], authPresent: false });
    assert.equal(JSON.stringify(snapshot), '{}');
  }
  const result = compareDataRoot(before, after, policy, validate);
  check(result, 'pass');
  for (const value of [before, after, before.inventoryEntries, after.inventoryEntries, result]) {
    for (const view of [JSON.stringify(value), inspect(value, { showHidden: true, depth: null })]) {
      for (const secret of privateValues) assert.ok(!view.includes(secret));
    }
  }
});
