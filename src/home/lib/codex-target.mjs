/** Verifies offline which native Codex executable a carded launch will run. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseJsonText } from './json-file.mjs';

function launcherTarget(platformArch, triple, executable) {
  return Object.freeze({ triple, platformPackage: `@openai/codex-${platformArch}`, executable });
}

export const CODEX_TRIPLES = Object.freeze({
  'win32-x64': launcherTarget('win32-x64', 'x86_64-pc-windows-msvc', 'bin/codex.exe'),
  'win32-arm64': launcherTarget('win32-arm64', 'aarch64-pc-windows-msvc', 'bin/codex.exe'),
  'linux-x64': launcherTarget('linux-x64', 'x86_64-unknown-linux-musl', 'bin/codex'),
  'linux-arm64': launcherTarget('linux-arm64', 'aarch64-unknown-linux-musl', 'bin/codex'),
  'darwin-x64': launcherTarget('darwin-x64', 'x86_64-apple-darwin', 'bin/codex'),
  'darwin-arm64': launcherTarget('darwin-arm64', 'aarch64-apple-darwin', 'bin/codex'),
});

const REFUSALS = {
  PLATFORM: 'Unsupported Codex platform or architecture.',
  LAYOUT: 'Invalid Codex package layout.',
  LINK: 'A Codex target path contains a symbolic link or junction.',
  QUALIFICATION: 'Invalid Codex target qualification.',
  VERSION: 'Codex target versions or triple do not match the qualification.',
  FILE: 'A qualified Codex target file is missing, unreadable, or has the wrong type or size.',
  DIGEST: 'A Codex target file does not match its qualified SHA-256 digest.',
};

function refuse(reason, relativePath) {
  const error = new Error(REFUSALS[reason]);
  error.code = `ECODEXTARGET_${reason}`;
  if (relativePath !== undefined) error.relativePath = relativePath;
  throw error;
}

function targetStat(file, reason, relativePath, optional = false) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    refuse(reason, relativePath);
  }
  if (stat.isSymbolicLink()) refuse('LINK', relativePath);
  return stat;
}

function fileStat(root, relativePath, reason, errorPath = relativePath) {
  const directories = relativePath.split('/');
  const name = directories.pop();
  for (const segment of directories) {
    root = path.join(root, segment);
    if (!targetStat(root, reason, errorPath).isDirectory()) refuse(reason, errorPath);
  }
  const stat = targetStat(path.join(root, name), reason, errorPath);
  if (!stat.isFile()) refuse(reason, errorPath);
  return stat;
}

function readVersion(root) {
  const relativePath = 'package.json';
  const file = path.join(root, relativePath);
  fileStat(root, relativePath, 'LAYOUT');
  let manifest;
  try {
    manifest = parseJsonText(file, fs.readFileSync(file, 'utf8'));
  } catch {
    refuse('LAYOUT', relativePath);
  }
  if (manifest?.name !== '@openai/codex' || typeof manifest.version !== 'string' || !manifest.version) {
    refuse('LAYOUT', relativePath);
  }
  return manifest.version;
}

function findPlatformPackage(packageRoot, platformPackage) {
  const segments = ['node_modules', ...platformPackage.split('/')];
  for (let ancestor = packageRoot; ; ancestor = path.dirname(ancestor)) {
    // The launcher resolves the package from its own npm module, which skips node_modules/node_modules.
    if (path.basename(ancestor) !== 'node_modules') {
      let candidate = ancestor;
      for (const segment of segments) {
        candidate = path.join(candidate, segment);
        const relativePath = path.relative(packageRoot, candidate).split(path.sep).join('/');
        const stat = targetStat(candidate, 'LAYOUT', relativePath, true);
        if (!stat) {
          candidate = null;
          break;
        }
        if (!stat.isDirectory()) refuse('LAYOUT', relativePath);
      }
      if (candidate) return candidate;
    }
    if (ancestor === path.dirname(ancestor)) return null;
  }
}

export function resolveCodexNative({ packageRoot, platform = process.platform, arch = process.arch }) {
  const target = CODEX_TRIPLES[`${platform}-${arch}`];
  if (!target) refuse('PLATFORM');
  if (typeof packageRoot !== 'string' || !path.isAbsolute(packageRoot)) refuse('LAYOUT');
  packageRoot = path.resolve(packageRoot);
  if (!targetStat(packageRoot, 'LAYOUT').isDirectory()) refuse('LAYOUT');
  const wrapperVersion = readVersion(packageRoot);
  const platformPackageRoot = findPlatformPackage(packageRoot, target.platformPackage);
  const nativeVersion = platformPackageRoot ? readVersion(platformPackageRoot) : null;
  const vendorTripleRoot = path.join(platformPackageRoot ?? packageRoot, 'vendor', target.triple);
  fileStat(platformPackageRoot ?? packageRoot, `vendor/${target.triple}/${target.executable}`,
    'LAYOUT', target.executable);
  return {
    packageRoot, wrapperVersion, platformPackageRoot, nativeVersion, triple: target.triple,
    vendorTripleRoot, executablePath: path.join(vendorTripleRoot, target.executable),
  };
}

function isRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasKeys(value, keys) {
  return isRecord(value) && Reflect.ownKeys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key));
}

function isRelativeFile(file) {
  // Keep entries portable and prevent Windows separators, drive paths and alternate data streams.
  if (typeof file !== 'string' || /[\\:\0]/.test(file)) return false;
  return file.split('/').every((segment) =>
    segment && segment !== '.' && segment !== '..' &&
    (process.platform !== 'win32' || !/[. ]$/.test(segment)));
}

function qualifiedFiles(entry, executable) {
  if (!hasKeys(entry, ['schema', 'id', 'wrapper_version', 'native_version', 'triple', 'files']) ||
      entry.schema !== 1 || typeof entry.id !== 'string' || !entry.id.length ||
      typeof entry.wrapper_version !== 'string' ||
      (entry.native_version !== null && typeof entry.native_version !== 'string') ||
      typeof entry.triple !== 'string' || !isRecord(entry.files)) {
    refuse('QUALIFICATION');
  }
  if (!Object.hasOwn(entry.files, executable)) refuse('QUALIFICATION', executable);
  const files = [];
  for (const relativePath of Reflect.ownKeys(entry.files)) {
    if (!isRelativeFile(relativePath)) {
      refuse('QUALIFICATION', typeof relativePath === 'string' ? relativePath : undefined);
    }
    const file = entry.files[relativePath];
    if (!hasKeys(file, ['size', 'sha256']) || !Number.isSafeInteger(file.size) || file.size < 0 ||
        typeof file.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(file.sha256)) {
      refuse('QUALIFICATION', relativePath);
    }
    files.push(Object.freeze({ path: relativePath, size: file.size === 0 ? 0 : file.size, sha256: file.sha256 }));
  }
  return files.sort((left, right) => {
    if (left.path === right.path) return 0;
    return left.path < right.path ? -1 : 1;
  });
}

async function hashSha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function verifyCodexTarget({
  packageRoot, qualification, platform = process.platform, arch = process.arch, hashFile = hashSha256,
}) {
  const target = resolveCodexNative({ packageRoot, platform, arch });
  const { executable } = CODEX_TRIPLES[`${platform}-${arch}`];
  const files = qualifiedFiles(qualification, executable);
  const { id, wrapper_version, native_version, triple } = qualification;
  if (wrapper_version !== target.wrapperVersion || native_version !== target.nativeVersion || triple !== target.triple) {
    refuse('VERSION');
  }
  for (const file of files) {
    if (fileStat(target.vendorTripleRoot, file.path, 'FILE').size !== file.size) refuse('FILE', file.path);
    let digest;
    try {
      digest = await hashFile(path.join(target.vendorTripleRoot, file.path));
    } catch {
      refuse('FILE', file.path);
    }
    if (digest !== file.sha256) refuse('DIGEST', file.path);
  }
  return Object.freeze({
    schema: 1, qualification_id: id, executable_path: target.executablePath,
    package_root: target.packageRoot, wrapper_version, native_version, triple,
    files: Object.freeze(files),
  });
}
