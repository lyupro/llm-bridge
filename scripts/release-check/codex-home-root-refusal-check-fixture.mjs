/** Creates and verifies the paired disposable Windows repositories required by Plan_86 D4. */
import { constants, lstatSync, realpathSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, open, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveCodexHome } from '../../src/home/lib/codex-home.mjs';
import { spawnCaptured } from '../../src/home/lib/runner/codex-cmd.mjs';
import { powerShellArgs } from './codex-home-root-refusal-witness.mjs';

const local = /^[a-z]:[\\/]/i;
const pathKey = (file) => path.resolve(file).toLowerCase();

function* parents(file) {
  for (;;) {
    yield file;
    const parent = path.dirname(file);
    if (parent === file) return;
    file = parent;
  }
}

function lstat(file) {
  try {
    return lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// Resolve even a missing protected directory through its first existing ancestor.
function physicalLocation(file) {
  const absolute = path.resolve(file);
  for (const ancestor of parents(absolute)) {
    if (lstat(ancestor)) return path.join(realpathSync.native(ancestor), path.relative(ancestor, absolute));
  }
  throw new Error(`Could not resolve fixture boundary: ${file}`);
}

export function directoryIdentity(file) {
  const resolved = realpathSync.native(file);
  const stat = statSync(resolved, { bigint: true });
  if (!local.test(resolved) || !stat.isDirectory() || stat.ino <= 0n) {
    throw new Error(`Local Windows directory identity unavailable: ${file}`);
  }
  for (const ancestor of parents(path.resolve(file))) {
    if (lstatSync(ancestor).isSymbolicLink() || pathKey(file) !== pathKey(resolved)) {
      throw new Error(`Redirected fixture directory: ${file}`);
    }
  }
  return { path: resolved, id: `${stat.dev}:${stat.ino}` };
}

function contains(root, child) {
  const relative = path.relative(pathKey(root), pathKey(child));
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..\\'));
}

function overlaps(left, right) {
  return contains(left, right) || contains(right, left);
}

export function matchingEnv(env, name) {
  return Object.entries(env).filter(([key, value]) => key.toLowerCase() === name && value).map(([, value]) => value);
}

export function assertFixtureParent(parent, { env, testTree, repoRoot }) {
  if (!local.test(parent)) throw new Error('Fixture parent must be an absolute local Windows directory.');
  const fixture = directoryIdentity(parent);
  if (testTree && !contains(directoryIdentity(testTree).path, fixture.path)) {
    throw new Error('Test fixture parent must be inside its disposable test tree.');
  }
  const homes = [resolveCodexHome({ env: {} }), ...matchingEnv(env, 'codex_home')];
  const temp = [...matchingEnv(env, 'temp'), ...matchingEnv(env, 'tmp')];
  if (!testTree) {
    temp.push(os.tmpdir(), ...matchingEnv(env, 'systemroot').map((root) => path.join(root, 'Temp')));
    temp.push(...matchingEnv(env, 'localappdata').map((root) => path.join(root, 'Temp')));
  }
  for (const [label, roots] of [["the operator's Codex home", homes], ['TEMP, TMP or the system temp directory', temp]]) {
    for (const root of roots) {
      if (overlaps(physicalLocation(root), fixture.path)) throw new Error(`Fixture parent overlaps ${label}: ${root}`);
    }
  }
  for (const ancestor of parents(fixture.path)) {
    if (lstat(path.join(ancestor, '.git')) || pathKey(ancestor) === pathKey(repoRoot.path)) {
      throw new Error(`Fixture parent is inside a Git working copy: ${ancestor}`);
    }
  }
  return fixture;
}

export async function gitOutput(args, { cwd, env }) {
  const gitEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^git_/i.test(key)));
  const result = await spawnCaptured('git', args, {
    cwd, env: { ...gitEnv, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL' }, timeout: 15_000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${result.error?.message ?? result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

async function fixtureAcl(powerShell, cwd, fileName, env) {
  const relativeFile = `'./${fileName}'`;
  const entries = fileName ? `@('.', ${relativeFile})` : "@('.')";
  const script = `
    $ErrorActionPreference = 'Stop'
    if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot([Environment]::CurrentDirectory)).DriveType -eq 'Network') {
      throw 'Fixture must be on a local Windows drive'
    }
    foreach ($entry in ${entries}) {
      (Get-Acl -LiteralPath $entry).GetSecurityDescriptorSddlForm(
        [Security.AccessControl.AccessControlSections]'Owner, Group, Access')
    }
  `;
  const result = await spawnCaptured(powerShell, powerShellArgs(script), { cwd, env, timeout: 20_000 });
  if (result.error || result.status !== 0 || !result.stdout.trim()) {
    throw new Error(`Fixture ACL check failed at ${cwd}: ${result.error?.message ?? result.stderr.trim()}`);
  }
  return result.stdout;
}

export async function createFixture(parent, { env, powerShell, fileName, seedHex }) {
  // D4 compares the ordinary user's inherited ACLs before Codex can change them during setup.
  await fixtureAcl(powerShell, parent.path, null, env);
  if (directoryIdentity(parent.path).id !== parent.id) throw new Error('Fixture parent identity changed.');
  const attempt = await mkdtemp(path.join(parent.path, 'codex-home-root-refusal-'));
  const arms = [];
  for (const name of ['control', 'home']) {
    const cwd = path.join(attempt, name);
    await mkdir(cwd);
    const identity = directoryIdentity(cwd);
    await gitOutput(['init', '-q', '--template='], { cwd: identity.path, env });
    const target = path.join(identity.path, fileName);
    await writeFile(target, Buffer.from(seedHex, 'hex'), { flag: 'wx' });
    const handle = await open(target, constants.O_RDWR);
    await handle.close();
    arms.push({ ...identity, target });
  }
  const [control, home] = arms;
  const [controlAcl, homeAcl] = await Promise.all(arms.map(({ path }) => fixtureAcl(powerShell, path, fileName, env)));
  if (control.id === home.id || controlAcl !== homeAcl) throw new Error('Fixture identities or inherited ACLs do not match D4.');
  return { attempt, control, home };
}
