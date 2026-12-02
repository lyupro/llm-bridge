import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CODEX_TRIPLES, resolveCodexNative, verifyCodexTarget } from '../src/home/lib/codex-target.mjs';
import { makeTempTree } from './temp-tree.mjs';

const windows = { platform: 'win32', arch: 'x64' };
const triple = 'x86_64-pc-windows-msvc';
const executable = 'bin/codex.exe';
const helper = 'codex-path/rg.exe';
const wrapperVersion = '0.172.0';
const nativeVersion = '0.172.0-win32-x64';
const digest = (content) => createHash('sha256').update(content).digest('hex');
const refusal = (reason, relativePath) => ({
  code: `ECODEXTARGET_${reason}`, ...(relativePath ? { relativePath } : {}),
});

function write(root, relativePath, content) {
  const file = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function manifest(root, version) {
  write(root, 'package.json', JSON.stringify({ name: '@openai/codex', version }));
}

function installation(layout = 'nested') {
  const root = makeTempTree('codex-target-');
  const packageRoot = path.join(root, 'node_modules', '@openai', 'codex');
  const nested = path.join(packageRoot, 'node_modules', '@openai', 'codex-win32-x64');
  const ancestor = path.join(root, 'node_modules', '@openai', 'codex-win32-x64');
  manifest(packageRoot, wrapperVersion);
  const platformPackageRoot = { nested, ancestor, vendor: null }[layout];
  if (platformPackageRoot) manifest(platformPackageRoot, nativeVersion);
  const vendorTripleRoot = path.join(platformPackageRoot ?? packageRoot, 'vendor', triple);
  const files = {};
  for (const [relativePath, content] of [[helper, 'rg'], [executable, 'codex']]) {
    write(vendorTripleRoot, relativePath, content);
    files[relativePath] = { size: Buffer.byteLength(content), sha256: digest(content) };
  }
  return {
    options: {
      ...windows, packageRoot, qualification: {
        schema: 1, id: 'windows-test', wrapper_version: wrapperVersion,
        native_version: platformPackageRoot ? nativeVersion : null, triple, files,
      },
    },
    root, ancestor, platformPackageRoot, vendorTripleRoot,
  };
}

test('the six native launcher targets are frozen with their npm package and executable', () => {
  assert.ok(Object.isFrozen(CODEX_TRIPLES));
  assert.deepEqual(Object.keys(CODEX_TRIPLES).sort(), [
    'darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64',
  ]);
  for (const [key, expectedTriple] of Object.entries({
    'win32-x64': triple,
    'win32-arm64': 'aarch64-pc-windows-msvc',
    'linux-x64': 'x86_64-unknown-linux-musl',
    'linux-arm64': 'aarch64-unknown-linux-musl',
    'darwin-x64': 'x86_64-apple-darwin',
    'darwin-arm64': 'aarch64-apple-darwin',
  })) {
    assert.ok(Object.isFrozen(CODEX_TRIPLES[key]));
    assert.deepEqual(CODEX_TRIPLES[key], {
      triple: expectedTriple,
      platformPackage: `@openai/codex-${key}`,
      executable: key.startsWith('win32-') ? executable : 'bin/codex',
    });
  }
});

for (const layout of ['nested', 'ancestor', 'vendor']) {
  test(`resolves the ${layout} layout in launcher order`, async () => {
    const { options, ancestor, platformPackageRoot, vendorTripleRoot } = installation(layout);
    if (layout === 'nested') {
      manifest(ancestor, '0.171.0-win32-x64');
      write(ancestor, `vendor/${triple}/${executable}`, 'ancestor');
    }
    const { packageRoot } = options;
    assert.deepEqual(resolveCodexNative({ ...options, packageRoot: `${packageRoot}${path.sep}.` }), {
      packageRoot, wrapperVersion, platformPackageRoot, nativeVersion: options.qualification.native_version,
      triple, vendorTripleRoot, executablePath: path.join(vendorTripleRoot, executable),
    });
    assert.equal((await verifyCodexTarget(options)).native_version, options.qualification.native_version);
  });
}

test('the first platform package is validated even when an ancestor package exists', () => {
  const { options, platformPackageRoot, ancestor } = installation();
  manifest(ancestor, nativeVersion);
  write(platformPackageRoot, 'package.json', '{private manifest text');
  assert.throws(() => resolveCodexNative(options), {
    ...refusal('LAYOUT', 'package.json'), message: 'Invalid Codex package layout.',
  });
});

test('rejects unsupported targets and missing, wrong-name or invalid wrapper layouts', () => {
  const { root, options, vendorTripleRoot } = installation();
  assert.throws(() => resolveCodexNative({ ...options, arch: 'ia32' }), refusal('PLATFORM'));
  assert.throws(() => resolveCodexNative({ ...options, packageRoot: path.join(root, 'missing') }), refusal('LAYOUT'));
  fs.unlinkSync(path.join(vendorTripleRoot, executable));
  assert.throws(() => resolveCodexNative(options), refusal('LAYOUT', executable));
  fs.mkdirSync(path.join(vendorTripleRoot, executable));
  assert.throws(() => resolveCodexNative(options), refusal('LAYOUT', executable));
  write(options.packageRoot, 'package.json', '{"name":"other","version":"1"}');
  assert.throws(() => resolveCodexNative(options), refusal('LAYOUT', 'package.json'));
  write(options.packageRoot, 'package.json', '{"name":"@openai/codex","version":1}');
  assert.throws(() => resolveCodexNative(options), refusal('LAYOUT', 'package.json'));
});

for (const relativePath of [executable, helper]) {
  test(`rejects a junction or symlink in the ${relativePath} chain`, async (context) => {
    const { root, options, vendorTripleRoot } = installation();
    const directory = path.join(vendorTripleRoot, path.posix.dirname(relativePath));
    const actualDirectory = path.join(root, 'actual-directory');
    fs.renameSync(directory, actualDirectory);
    try {
      fs.symlinkSync(actualDirectory, directory, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
      context.skip(`Cannot create a directory link on this host (${error.code}).`);
      return;
    }
    await assert.rejects(verifyCodexTarget(options), refusal('LINK', relativePath));
  });
}

test('requires the wrapper, native and platform triple to agree with the entry', async () => {
  const { options } = installation();
  for (const key of ['wrapper_version', 'native_version', 'triple']) {
    const qualification = { ...options.qualification, [key]: 'mismatch' };
    await assert.rejects(verifyCodexTarget({ ...options, qualification }), refusal('VERSION'));
  }
});

test('rejects malformed qualifications before hashing', async () => {
  const { options } = installation();
  const qualification = options.qualification;
  const { [executable]: executableEntry, ...helpers } = qualification.files;
  const malformed = [
    [{ ...qualification, extra: true }],
    [{ ...qualification, id: '' }],
    [{ ...qualification, schema: 2 }],
    [{ ...qualification, files: helpers }, executable],
  ];
  for (const key of ['codex-path/../rg.exe', '/rg.exe', 'C:/rg.exe', 'codex-path\\rg.exe']) {
    malformed.push([{ ...qualification, files: { ...qualification.files, [key]: executableEntry } }, key]);
  }
  for (const entry of [
    { ...executableEntry, extra: true }, { ...executableEntry, size: -1 },
    { ...executableEntry, size: Number.MAX_SAFE_INTEGER + 1 },
    { ...executableEntry, sha256: 'A'.repeat(64) }, { ...executableEntry, sha256: 'a'.repeat(63) },
    { size: 5 },
  ]) {
    malformed.push([{ ...qualification, files: { ...helpers, [executable]: entry } }, executable]);
  }
  let calls = 0;
  for (const [entry, relativePath] of malformed) {
    await assert.rejects(verifyCodexTarget({
      ...options, qualification: entry, hashFile: () => { calls++; },
    }), refusal('QUALIFICATION', relativePath));
  }
  assert.equal(calls, 0);
});

test('rejects a changed helper byte, a size mismatch and missing or non-regular helpers', async () => {
  const { options, vendorTripleRoot } = installation();
  const helperPath = write(vendorTripleRoot, helper, 'rG');
  await assert.rejects(verifyCodexTarget(options), {
    ...refusal('DIGEST', helper), message: 'A Codex target file does not match its qualified SHA-256 digest.',
  });
  write(vendorTripleRoot, helper, 'rg-extra');
  await assert.rejects(verifyCodexTarget(options), refusal('FILE', helper));
  fs.unlinkSync(helperPath);
  await assert.rejects(verifyCodexTarget(options), refusal('FILE', helper));
  fs.mkdirSync(helperPath);
  await assert.rejects(verifyCodexTarget(options), refusal('FILE', helper));
});

test('hashes each listed path once and returns a frozen, sorted JSON snapshot', async () => {
  const { options, vendorTripleRoot } = installation();
  const emptyHelper = 'codex-package.json';
  write(vendorTripleRoot, emptyHelper, '');
  options.qualification.files[emptyHelper] = { size: -0, sha256: digest('') };
  const calls = [];
  const snapshot = await verifyCodexTarget({ ...options, hashFile: async (file) => {
    calls.push(file);
    return digest(await fs.promises.readFile(file));
  } });
  assert.deepEqual(calls, [executable, emptyHelper, helper].map((file) => path.join(vendorTripleRoot, file)));
  assert.deepEqual(snapshot, {
    schema: 1, qualification_id: 'windows-test', executable_path: path.join(vendorTripleRoot, executable),
    package_root: options.packageRoot, wrapper_version: wrapperVersion, native_version: nativeVersion, triple,
    files: [
      { path: executable, ...options.qualification.files[executable] },
      { path: emptyHelper, size: 0, sha256: digest('') },
      { path: helper, ...options.qualification.files[helper] },
    ],
  });
  assert.ok(Object.isFrozen(snapshot));
  assert.ok(Object.isFrozen(snapshot.files));
  assert.ok(snapshot.files.every(Object.isFrozen));
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot);
});

test('the offline target module has no process or network imports', () => {
  const source = fs.readFileSync(new URL('../src/home/lib/codex-target.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /["'](?:node:)?(?:child_process|net|https?)(?:\/[^"']*)?["']/);
});
