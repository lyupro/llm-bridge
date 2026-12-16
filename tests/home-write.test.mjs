/** Verifies the Plan_62 D22 artifact-id boundary before any home filesystem write occurs. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  LAUNCH_ADMISSION_HOME_WRITES, OCCUPANCY_HOME_WRITES, OCCUPANCY_REPAIR_HOME_WRITES,
} from '../scripts/home-write-inventory.mjs';
import { writeHomeJsonAtomic } from '../src/home/lib/atomic-json.mjs';
import { launchAdmissionRecordName } from '../src/home/lib/launch-admission-format.mjs';
import { HOME_ARTIFACTS } from '../src/home/lib/home-registry.mjs';
import { createHomeWriter, createSandboxSetupRootWriter } from '../src/home/lib/home-write.mjs';
import { OCCUPANCY_MARKER_FILE, occupancyRecordFile } from '../src/home/lib/occupancy-format.mjs';
import { makeTempTree, removeTempTree } from './temp-tree.mjs';

function isRegistryError(error, id, absolutePath) {
  return error.code === 'EHOMEREGISTRY'
    && error.message.includes(id)
    && error.message.includes(absolutePath);
}

function dotTemporary(absolutePath) {
  return path.join(
    path.dirname(absolutePath),
    `.${path.basename(absolutePath)}.${randomUUID()}.tmp`,
  );
}

test('sandbox setup and brand writers refuse each other’s ids before mkdir', () => {
  const tree = makeTempTree('sandbox-setup-writer-');
  const home = path.join(tree, 'home');
  const root = path.join(home, 'state', 'sandbox-setup');
  const file = path.join(root, `${'b'.repeat(64)}.json`);
  const brand = createHomeWriter({ root: home });
  const setup = createSandboxSetupRootWriter(root);
  const refused = { code: 'EHOMEREGISTRY' };

  assert.throws(() => brand.mkdirSync('sandbox-setup', home), refused);
  assert.throws(() => brand.mkdir('sandbox-setup', root), refused);
  assert.throws(() => brand.assertArtifact('sandbox-setup', file), refused);
  for (const { id, rootKind } of HOME_ARTIFACTS) {
    if (rootKind !== 'brand') continue;
    assert.throws(() => setup.mkdirSync(id, root), refused);
    assert.throws(() => setup.assertArtifact(id, file), refused);
  }
  assert.throws(() => setup.mkdir('sandbox-setup', home), refused);
  assert.throws(() => setup.mkdirSync('sandbox-setup', path.join(root, 'nested')), refused);
  assert.throws(() => setup.assertArtifact('sandbox-setup', path.join(home, path.basename(file))), refused);
  assert.equal(fs.existsSync(home), false);

  const side = `${file}.${randomUUID()}.tmp`;
  setup.mkdirSync('sandbox-setup', root);
  setup.writeFileSync('sandbox-setup', side, 'shared');
  setup.renameSync('sandbox-setup', side, file);
  assert.equal(fs.readFileSync(file, 'utf8'), 'shared');
});

test('admission writes are inventoried and confined to their registered paths', async () => {
  const { module, artifact, sinks } = LAUNCH_ADMISSION_HOME_WRITES;
  const source = fs.readFileSync(new URL(`../${module}`, import.meta.url), 'utf8');
  for (const [sink, count] of Object.entries(sinks)) {
    assert.equal(source.split(`${sink}(`).length - 1, count, sink);
  }

  const root = makeTempTree('home-write-admission-');
  const writer = createHomeWriter({ root });
  const directory = path.join(root, 'state', 'admissions');
  const unrelated = path.join(directory, 'unrelated.bin');
  assert.throws(() => writer.open(artifact, unrelated, 'wx+'), { code: 'EHOMEREGISTRY' });
  assert.throws(() => writer.mkdir('config', directory), { code: 'EHOMEREGISTRY' });
  assert.equal(fs.existsSync(directory), false);

  await writer.mkdir(artifact, directory);
  const target = path.join(directory, launchAdmissionRecordName(Buffer.alloc(32)));
  const handle = await writer.open(artifact, target, 'wx+');
  await handle.close();
  assert.deepEqual(fs.readdirSync(directory), [path.basename(target)]);
});

test('declared sync and promise writers preserve node:fs results and contents', async () => {
  const tree = makeTempTree('home-write-allowed-');
  const root = path.join(tree, 'home');
  const writer = createHomeWriter({ root });
  const nativeMkdirResult = fs.mkdirSync(path.join(tree, 'native-root'), { recursive: true });
  const mkdirResult = writer.mkdirSync('config', root);
  assert.equal(typeof mkdirResult, typeof nativeMkdirResult);

  const configPath = path.join(root, 'config.json');
  const nativeWriteResult = fs.writeFileSync(path.join(tree, 'native.txt'), 'sync');
  assert.equal(writer.writeFileSync('config', configPath, 'sync'), nativeWriteResult);
  assert.equal(fs.readFileSync(configPath, 'utf8'), 'sync');

  const asyncWriteResult = await writer.writeFile('config', configPath, 'async');
  assert.equal(asyncWriteResult, await fs.promises.writeFile(path.join(tree, 'native-async.txt'), 'async'));
  assert.equal(fs.readFileSync(configPath, 'utf8'), 'async');

  const descriptor = writer.openSync('config', configPath, 'r');
  assert.equal(typeof descriptor, 'number');
  assert.equal(fs.readFileSync(descriptor, 'utf8'), 'async');
  fs.closeSync(descriptor);
  const handle = await writer.open('config', configPath, 'r');
  assert.equal(await handle.readFile('utf8'), 'async');
  await handle.close();

  const temporaryPath = dotTemporary(configPath);
  assert.equal(writer.renameSync('config', configPath, temporaryPath), undefined);
  assert.equal(fs.readFileSync(temporaryPath, 'utf8'), 'async');
  assert.equal(writer.renameSync('config', temporaryPath, configPath), undefined);
  const lockPath = `${configPath}.lock`;
  assert.equal(await writer.rename('config', configPath, lockPath), undefined);
  assert.equal(await writer.rename('config', lockPath, configPath), undefined);

  assert.equal(writer.unlinkSync('config', configPath), undefined);
  assert.equal(fs.existsSync(configPath), false);
  await writer.writeFile('config', configPath, 'remove asynchronously');
  assert.equal(await writer.unlink('config', configPath), undefined);
  assert.equal(fs.existsSync(configPath), false);

  const nativeAsyncMkdirResult = await fs.promises.mkdir(path.join(tree, 'native-async-dir'), { recursive: true });
  const diagnosticsDir = path.join(root, 'state', 'diagnostics');
  const asyncMkdirResult = await writer.mkdir('diagnostics', diagnosticsDir);
  assert.equal(typeof asyncMkdirResult, typeof nativeAsyncMkdirResult);
  assert.equal(writer.rmdirSync('diagnostics', diagnosticsDir), undefined);
  assert.equal(fs.existsSync(diagnosticsDir), false);
});

test('occupancy uses the inventoried atomic operations and requires its own writer', () => {
  const { module, artifact, sinks } = OCCUPANCY_HOME_WRITES;
  assert.equal(artifact, 'occupancy');
  const source = fs.readFileSync(new URL(`../${module}`, import.meta.url), 'utf8');
  for (const [sink, count] of Object.entries(sinks)) {
    assert.equal(source.split(`${sink}(`).length - 1, count, sink);
  }

  const tree = makeTempTree('home-write-occupancy-refused-');
  const root = path.join(tree, 'brand');
  const writer = createHomeWriter({ root });
  for (const name of [OCCUPANCY_MARKER_FILE, occupancyRecordFile('a'.repeat(64))]) {
    assert.throws(() => writeHomeJsonAtomic(writer, artifact, path.join(root, name), {}, { parent: 'existing' }), {
      code: 'EHOMEREGISTRY',
    });
  }
  assert.throws(() => writer.mkdirSync(artifact, root), { code: 'EHOMEREGISTRY' });
  assert.equal(fs.existsSync(root), false);
});

test('occupancy repair uses the inventoried directory creation operation', () => {
  const { module, artifact, sinks } = OCCUPANCY_REPAIR_HOME_WRITES;
  assert.equal(artifact, 'occupancy');
  const source = fs.readFileSync(new URL(`../${module}`, import.meta.url), 'utf8');
  for (const [sink, count] of Object.entries(sinks)) {
    assert.equal(source.split(`${sink}(`).length - 1, count, sink);
  }
});

test('wrong ids, undeclared names and paths outside the home fail before creating files', () => {
  const tree = makeTempTree('home-write-refused-');
  const root = path.join(tree, 'home');
  const writer = createHomeWriter({ root });
  const attempts = [
    ['conventions', path.join(root, 'config.json')],
    ['config', path.join(root, 'undeclared.json')],
    ['config', path.join(tree, 'outside.json')],
    ['config', path.join(root, '..', 'escaped.json')],
  ];

  for (const [id, absolutePath] of attempts) {
    assert.throws(
      () => writer.writeFileSync(id, absolutePath, 'must not be written'),
      (error) => isRegistryError(error, id, absolutePath),
    );
    assert.equal(fs.existsSync(absolutePath), false, absolutePath);
  }
});

test('rename across artifact ids and mkdir outside declared directories are refused', () => {
  const tree = makeTempTree('home-write-directory-');
  const root = path.join(tree, 'home');
  const writer = createHomeWriter({ root });
  const configPath = path.join(root, 'config.json');
  const conventionsPath = path.join(root, 'conventions.md');

  assert.throws(
    () => writer.renameSync('config', configPath, conventionsPath),
    (error) => isRegistryError(error, 'config', conventionsPath),
  );
  assert.equal(fs.existsSync(conventionsPath), false);

  const undeclaredDirectory = path.join(root, 'unregistered', 'nested');
  assert.throws(
    () => writer.mkdirSync('config', undeclaredDirectory),
    (error) => isRegistryError(error, 'config', undeclaredDirectory),
  );
  assert.equal(fs.existsSync(root), false);

  const wrongArtifactDirectory = path.join(root, 'state', 'dispatchers');
  assert.throws(
    () => writer.mkdirSync('config', wrongArtifactDirectory),
    (error) => isRegistryError(error, 'config', wrongArtifactDirectory),
  );
  assert.equal(fs.existsSync(root), false);
});

test('copyFile accepts external sources only for caller-declared image members', async () => {
  const tree = makeTempTree('home-write-copy-');
  const root = path.join(tree, 'home');
  const source = path.join(tree, 'package-image.mjs');
  fs.writeFileSync(source, 'package image');

  const undeclaredPath = path.join(root, 'image', 'hooks', 'undeclared.mjs');
  const undeclaredWriter = createHomeWriter({ root });
  assert.throws(
    () => undeclaredWriter.copyFile('install-image', source, undeclaredPath),
    (error) => isRegistryError(error, 'install-image', undeclaredPath),
  );
  assert.equal(fs.existsSync(root), false);

  const member = 'image/hooks/guard.mjs';
  const destination = path.join(root, ...member.split('/'));
  const writer = createHomeWriter({ root, imageMembers: [member] });
  const mkdirResult = writer.mkdirSync('install-image', path.dirname(destination));
  assert.equal(typeof mkdirResult, 'string');
  assert.equal(await writer.copyFile('install-image', source, destination), undefined);
  assert.equal(fs.readFileSync(destination, 'utf8'), 'package image');
});

test('assertOutside admits only paths beyond the home root', () => {
  const tree = makeTempTree('home-write-outside-');
  const root = path.join(tree, 'home');
  const writer = createHomeWriter({ root });
  assert.doesNotThrow(() => writer.assertOutside(path.join(tree, 'claude', 'agents', 'codex-build.md')));
  assert.doesNotThrow(() => writer.assertOutside(path.join(tree, 'home-sibling', 'x')));
  for (const inside of [root, path.join(root, 'hooks', 'order-gate.mjs'), path.join(root, 'state', '..', 'config.json')]) {
    assert.throws(() => writer.assertOutside(inside), { code: 'EHOMEREGISTRY' });
  }
  assert.throws(() => writer.assertOutside('relative/path'), { code: 'EHOMEREGISTRY' });
});

test('the conventions seed may be published through the copier temporary', () => {
  const tree = makeTempTree('home-write-conventions-');
  const root = path.join(tree, 'home');
  const writer = createHomeWriter({ root });
  const target = path.join(root, 'conventions.md');
  const temporary = dotTemporary(target);
  writer.mkdirSync('conventions', root);
  writer.writeFileSync('conventions', temporary, 'seed', { flag: 'wx' });
  writer.renameSync('conventions', temporary, target);
  assert.deepEqual(fs.readdirSync(root), ['conventions.md']);
});

test('rmdir removes an allowed empty image folder through its artifact id', async (t) => {
  const tree = makeTempTree('home-write-rmdir-');
  t.after(() => removeTempTree(tree));
  const root = path.join(tree, 'home');
  const writer = createHomeWriter({ root, imageMembers: ['lib/runner/a.mjs'] });
  const folder = path.join(root, 'lib', 'runner');
  writer.mkdirSync('install-image', folder);
  assert.equal(await writer.rmdir('install-image', folder), undefined);
  assert.equal(fs.existsSync(folder), false);
  assert.equal(fs.existsSync(path.join(root, 'lib')), true);
});

test('rmdir refuses an undeclared folder without removing it', async (t) => {
  const tree = makeTempTree('home-write-rmdir-refused-');
  t.after(() => removeTempTree(tree));
  const root = path.join(tree, 'home');
  const writer = createHomeWriter({ root, imageMembers: ['lib/runner/a.mjs'] });
  const folder = path.join(root, 'undeclared');
  fs.mkdirSync(folder, { recursive: true });
  await assert.rejects(() => writer.rmdir('install-image', folder), { code: 'EHOMEREGISTRY' });
  assert.equal(fs.existsSync(folder), true);
});

test('rmdir accepts every ancestor of an image member, not only its direct parent', async (t) => {
  const tree = makeTempTree('home-write-rmdir-ancestor-');
  t.after(() => removeTempTree(tree));
  const root = path.join(tree, 'home');
  const writer = createHomeWriter({ root, imageMembers: ['agents/llm-bridge/agent.md'] });
  const folder = path.join(root, 'agents');
  fs.mkdirSync(folder, { recursive: true });
  await writer.rmdir('install-image', folder);
  assert.equal(fs.existsSync(folder), false);
});

test('only the recipient rules artifact can create and remove its directory chain', async (t) => {
  const tree = makeTempTree('home-write-recipient-rules-');
  t.after(() => removeTempTree(tree));
  const root = path.join(tree, 'home');
  const writer = createHomeWriter({ root, imageMembers: ['recipient/codex-home-1/rules/default.rules'] });
  const id = 'recipient-rules';
  const recipient = path.join(root, 'recipient');
  const allowed = [recipient];
  for (const generation of [1, 12]) {
    const generationDir = path.join(recipient, `codex-home-${generation}`);
    allowed.push(generationDir, path.join(generationDir, 'rules'));
  }

  for (const folder of allowed) {
    for (const wrongId of ['recipient-record', 'install-image']) {
      assert.throws(() => writer.mkdirSync(wrongId, folder), (error) => isRegistryError(error, wrongId, folder));
      assert.throws(() => writer.mkdir(wrongId, folder), (error) => isRegistryError(error, wrongId, folder));
    }
    assert.equal(fs.existsSync(folder), false);
    await writer.mkdir(id, folder);
    assert.equal(fs.existsSync(folder), true);
    writer.mkdirSync(id, folder);
  }

  for (const folder of allowed.reverse()) {
    for (const wrongId of ['recipient-record', 'install-image']) {
      assert.throws(() => writer.rmdirSync(wrongId, folder), (error) => isRegistryError(error, wrongId, folder));
      await assert.rejects(() => writer.rmdir(wrongId, folder), (error) => isRegistryError(error, wrongId, folder));
    }
    assert.equal(fs.existsSync(folder), true);
    await writer.rmdir(id, folder);
    assert.equal(fs.existsSync(folder), false);
    writer.mkdirSync(id, folder);
    writer.rmdirSync(id, folder);
    assert.equal(fs.existsSync(folder), false);
  }

  for (const folder of [
    root,
    path.join(recipient, 'codex-home-0'),
    path.join(recipient, 'codex-home-0', 'rules'),
    path.join(recipient, 'codex-home-01'),
    path.join(recipient, 'codex-home-01', 'rules'),
    path.join(recipient, 'codex-home-1', 'sessions'),
    path.join(recipient, 'codex-home-12', 'rules', 'nested'),
  ]) {
    assert.throws(() => writer.mkdirSync(id, folder), (error) => isRegistryError(error, id, folder));
    await assert.rejects(() => writer.rmdir(id, folder), (error) => isRegistryError(error, id, folder));
  }
  assert.equal(fs.existsSync(recipient), false);
});

test('the recipient rules writer can publish through the declared atomic temporary', (t) => {
  const tree = makeTempTree('home-write-recipient-atomic-');
  t.after(() => removeTempTree(tree));
  const root = path.join(tree, 'home');
  const writer = createHomeWriter({ root });
  const id = 'recipient-rules';
  const folder = path.join(root, 'recipient', 'codex-home-12', 'rules');
  const target = path.join(folder, 'llm-bridge.rules');
  const temporary = `${target}.${randomUUID()}.tmp`;
  const defaultRules = path.join(folder, 'default.rules');

  writer.mkdirSync(id, folder);
  assert.throws(() => writer.assertArtifact(id, defaultRules), (error) => isRegistryError(error, id, defaultRules));
  assert.throws(() => writer.assertArtifact('recipient-record', target), { code: 'EHOMEREGISTRY' });
  writer.writeFileSync(id, temporary, 'managed rules', 'utf8');
  writer.renameSync(id, temporary, target);
  assert.equal(fs.readFileSync(target, 'utf8'), 'managed rules');
  assert.deepEqual(fs.readdirSync(folder), ['llm-bridge.rules']);
});
