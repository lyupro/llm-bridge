import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { inspectHome } from '../../cli/home-inspection.mjs';
import { planHomeRemoval } from '../../cli/removal-plan.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const UUID = '12345678-1234-4123-8123-123456789abc';
const first = 'recipient/codex-home-1';
const second = 'recipient/codex-home-2';
const rules = 'rules/llm-bridge.rules';
const temporary = `${rules}.${UUID}.tmp`;
const recipientData = 'recipient Codex data';

function tree(t) {
  const root = makeTempTree('recipient-removal-');
  t.after(() => removeTempTree(root));
  return root;
}

function write(root, relative) {
  const filename = path.join(root, ...relative.split('/'));
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, 'fixture', 'utf8');
}

function inspect(root, imageMembers = []) {
  const reads = [];
  const stats = [];
  const relativeToRoot = (filename) => path.relative(root, filename).split(path.sep).join('/');
  const inspection = inspectHome(root, {
    imageMembers,
    lstat(filename) {
      stats.push(relativeToRoot(filename));
      return fs.lstatSync(filename);
    },
    readdir(filename) {
      reads.push(relativeToRoot(filename));
      return fs.readdirSync(filename);
    },
  });
  return { inspection, reads, stats };
}

function plan(command, inspection, imageMembers = []) {
  return planHomeRemoval({
    command, inspection, imageMembers, imageEvidence: new Map(),
    imagePolicy: { remove: true, reason: command === 'purge' ? 'purge' : 'last owner' },
    recordState: 'missing',
  });
}

test('recipient removal plans own only the managed rules and temporaries of each canonical generation', (t) => {
  const root = tree(t);
  const managed = [
    { relative: `${first}/${rules}`, role: 'primary' },
    { relative: `${first}/${temporary}`, role: 'atomic-temporary' },
    { relative: `${second}/${rules}`, role: 'primary' },
    { relative: `${second}/${temporary}`, role: 'atomic-temporary' },
  ];
  const expectedFiles = managed.map((entry) => ({
    ...entry, id: 'recipient-rules', removal: 'purge-only',
  }));
  const hidden = `${first}/sessions/history.jsonl`;
  for (const relative of [
    ...managed.map((entry) => entry.relative),
    `recipient/codex-home-0/${rules}`,
    `recipient/codex-home-01/${rules}`,
    `${first}/auth.json`,
    `${first}/config.toml`,
    `${first}/rules/default.rules`,
    `${first}/rules/subfolder/other.rules`,
    hidden,
    'recipient/notes.txt',
  ]) write(root, relative);

  // D14 still protects recipient data if image metadata lists a path under it.
  const imageMembers = [`${first}/rules/default.rules`, hidden];
  const { inspection, reads, stats } = inspect(root, imageMembers);
  const unknown = [
    { relative: 'recipient/codex-home-0', kind: 'directory' },
    { relative: 'recipient/codex-home-01', kind: 'directory' },
    { relative: `${first}/auth.json`, kind: 'file' },
    { relative: `${first}/config.toml`, kind: 'file' },
    { relative: `${first}/rules/default.rules`, kind: 'file' },
    { relative: `${first}/rules/subfolder`, kind: 'directory' },
    { relative: `${first}/sessions`, kind: 'directory' },
    { relative: 'recipient/notes.txt', kind: 'file' },
  ];
  const directories = [`${first}/rules`, `${second}/rules`, first, second, 'recipient'];
  assert.equal(inspection.root, 'present');
  assert.deepEqual(inspection.files, expectedFiles);
  assert.deepEqual(inspection.unknown, unknown);
  assert.deepEqual(inspection.directories, directories.map((relative) => ({ relative })));
  assert.deepEqual(inspection.links, []);
  assert.deepEqual(inspection.errors, []);
  assert.deepEqual(reads.sort(), ['', ...directories].sort());
  assert.equal(stats.some((relative) => relative.startsWith(`${first}/sessions/`)), false);

  for (const [command, action, reason] of [
    ['uninstall', 'keep', 'purge-only'],
    ['purge', 'remove', 'purge'],
  ]) {
    const result = plan(command, inspection, imageMembers);
    const recipientRows = result.rows.filter((row) => row.relative.startsWith('recipient/'));
    assert.equal(result.blocked, false);
    assert.deepEqual(recipientRows.filter((row) => row.id !== null), expectedFiles.map((file) => ({
      ...file, action, reason,
    })));
    assert.deepEqual(recipientRows.filter((row) => row.id === null), unknown.map(({ relative }) => ({
      relative, id: null, role: null, removal: null, action: 'keep', reason: recipientData,
    })));
    assert.deepEqual(result.directories.filter((row) => row.relative !== ''), directories.map((relative) => ({
      relative, action: 'keep', reason: recipientData,
    })));
  }
});

test('a linked recipient rules directory blocks removal without reading through it', (t) => {
  const root = tree(t);
  const target = tree(t);
  const rulesDirectory = `${first}/rules`;
  write(target, 'llm-bridge.rules');
  fs.mkdirSync(path.join(root, first), { recursive: true });
  try {
    fs.symlinkSync(target, path.join(root, rulesDirectory), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (!['EACCES', 'EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
    t.skip(`Cannot create a directory link on this platform (${error.code})`);
    return;
  }

  const { inspection, reads, stats } = inspect(root);
  assert.deepEqual(inspection.links, [{ relative: rulesDirectory }]);
  assert.deepEqual(inspection.files, []);
  assert.deepEqual(inspection.unknown, []);
  assert.deepEqual(inspection.errors, []);
  assert.deepEqual(reads, ['', 'recipient', first]);
  assert.deepEqual(stats, ['recipient', first, rulesDirectory]);

  for (const command of ['uninstall', 'purge']) {
    const result = plan(command, inspection);
    assert.equal(result.blocked, true);
    assert.deepEqual(result.rows.filter((row) => row.relative.startsWith('recipient/')), [{
      relative: rulesDirectory, id: null, role: null, removal: null, action: 'blocked', reason: 'link',
    }]);
    assert.equal(result.directories.some((row) => row.relative === rulesDirectory), false);
  }
});
