import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { checkCodexTargetSettings } from '../src/home/lib/codex-target-settings.mjs';
import { makeTempTree } from './temp-tree.mjs';

const refusal = (reason, which) => ({ code: `ECODEXSETTINGS_${reason}`, which });

function fixture(t) {
  const root = fs.realpathSync(makeTempTree('codex-target-settings-'));
  const codexHome = path.join(root, 'home');
  const repositoryRoot = path.join(root, 'repository');
  const cwd = path.join(repositoryRoot, 'one', 'two');
  const programData = path.join(root, 'program-data');
  const system = path.join(programData, 'OpenAI', 'Codex');
  for (const directory of [codexHome, cwd, system]) fs.mkdirSync(directory, { recursive: true });
  // Plan_85 checks to the filesystem root. Keep tests independent of the operator's ancestor configs.
  const outsideProjectDirs = new Set();
  for (let ancestor = path.dirname(root); ; ancestor = path.dirname(ancestor)) {
    outsideProjectDirs.add(path.join(ancestor, '.codex'));
    if (ancestor === path.dirname(ancestor)) break;
  }
  const lstatSync = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (outsideProjectDirs.has(file)) throw Object.assign(new Error('Outside fixture.'), { code: 'ENOENT' });
    return lstatSync(file, ...args);
  });
  return {
    root, system,
    options: {
      codexHome, cwd, repositoryRoot, homeConfigTemplate: null, systemProxy: 'direct',
      platform: 'win32', env: { ProgramData: programData },
    },
  };
}

function write(file, content = 'private fixture content') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

test('accepts absent settings and a byte-equal home template, returning a frozen snapshot', (t) => {
  const { options, root } = fixture(t);
  const absent = checkCodexTargetSettings(options);
  assert.deepEqual(absent, { schema: 1, home_config: 'absent', system_proxy: 'direct' });
  assert.ok(Object.isFrozen(absent));
  assert.deepEqual(checkCodexTargetSettings({
    ...options, cwd: options.repositoryRoot, env: { ProgramData: path.join(root, 'missing-program-data') },
  }), absent);
  const template = Buffer.from('model_provider = "openai"\r\n', 'utf8');
  write(path.join(options.codexHome, 'config.toml'), template);
  assert.deepEqual(checkCodexTargetSettings({ ...options, homeConfigTemplate: template }), {
    schema: 1, home_config: 'template', system_proxy: 'direct',
  });
});

test('refuses either Windows system file and absent or relative ProgramData', (t) => {
  const { options, system } = fixture(t);
  for (const env of [{}, { ProgramData: 'relative' }]) {
    assert.throws(() => checkCodexTargetSettings({ ...options, env }), refusal('SYSTEM', 'system-program-data'));
  }
  write(path.join(system, 'requirements.toml'));
  assert.throws(() => checkCodexTargetSettings(options), refusal('SYSTEM', 'system-requirements'));
  write(path.join(system, 'config.toml'));
  assert.throws(() => checkCodexTargetSettings(options), refusal('SYSTEM', 'system-config'));
});

test('checks /etc/codex on non-Windows platforms when /etc is a linked directory', (t) => {
  const { options, root, system } = fixture(t);
  const etc = path.join('/', 'etc');
  const systemLink = path.join(root, 'etc-link');
  fs.symlinkSync(path.dirname(system), systemLink, 'junction');
  const systemFolder = path.join(etc, 'codex');
  const lstatSync = fs.lstatSync;
  const statSync = fs.statSync;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (file === etc) return lstatSync(systemLink, ...args);
    if (file === systemFolder) return lstatSync(system, ...args);
    if (path.dirname(file) === systemFolder) return lstatSync(path.join(system, path.basename(file)), ...args);
    return lstatSync(file, ...args);
  });
  t.mock.method(fs, 'statSync', (file, ...args) => statSync(file === etc ? systemLink : file, ...args));
  const nonWindows = { ...options, platform: 'darwin', env: {} };
  assert.equal(checkCodexTargetSettings(nonWindows).home_config, 'absent');
  write(path.join(system, 'config.toml'));
  assert.throws(() => checkCodexTargetSettings(nonWindows), refusal('SYSTEM', 'system-config'));
});

test('refuses a home config without a template or with a one-byte difference without disclosing content', (t) => {
  const { options } = fixture(t);
  const file = path.join(options.codexHome, 'config.toml');
  write(file, 'secret_a');
  const expected = { ...refusal('HOME', 'home-config'), message: 'A Codex home settings check failed.' };
  assert.throws(() => checkCodexTargetSettings(options), expected);
  assert.throws(() => checkCodexTargetSettings({ ...options, homeConfigTemplate: Buffer.from('secret_b', 'utf8') }), expected);
});

for (const [name, which] of [['.env', 'home-dotenv'], ['managed_config.toml', 'home-managed-config'], ['config.toml', 'home-config']]) {
  test(`refuses a dangling link or directory at home ${name}`, (t) => {
    const { options, root } = fixture(t);
    const target = path.join(root, 'link-target');
    const file = path.join(options.codexHome, name);
    fs.symlinkSync(target, file, 'junction');
    const templateOptions = { ...options, homeConfigTemplate: Buffer.alloc(0) };
    assert.throws(() => checkCodexTargetSettings(templateOptions), refusal('HOME', which));
    const otherHome = path.join(root, 'other-home');
    fs.mkdirSync(path.join(otherHome, name), { recursive: true });
    assert.throws(() => checkCodexTargetSettings({ ...templateOptions, codexHome: otherHome }), refusal('HOME', which));
  });
}

test('refuses dotenv and managed home config files', (t) => {
  const { options } = fixture(t);
  write(path.join(options.codexHome, 'managed_config.toml'));
  assert.throws(() => checkCodexTargetSettings(options), refusal('HOME', 'home-managed-config'));
  write(path.join(options.codexHome, '.env'));
  assert.throws(() => checkCodexTargetSettings(options), refusal('HOME', 'home-dotenv'));
});

for (const location of ['working directory', 'repository root two levels above cwd', 'parent of the repository', 'filesystem root']) {
  test(`refuses project config at the ${location}`, (t) => {
    const { options, root } = fixture(t);
    const directories = {
      'working directory': options.cwd,
      'repository root two levels above cwd': options.repositoryRoot,
      'parent of the repository': root,
      'filesystem root': path.join(root, 'root-fixture'),
    };
    const projectConfigDir = path.join(directories[location], '.codex');
    write(path.join(projectConfigDir, 'config.toml'));
    if (location === 'filesystem root') {
      const atRoot = path.join(path.parse(root).root, '.codex');
      const lstatSync = fs.lstatSync;
      t.mock.method(fs, 'lstatSync', (file, ...args) => {
        if (file === atRoot) return lstatSync(projectConfigDir, ...args);
        if (path.dirname(file) === atRoot) return lstatSync(path.join(projectConfigDir, path.basename(file)), ...args);
        return lstatSync(file, ...args);
      });
    }
    assert.throws(() => checkCodexTargetSettings(options), refusal('PROJECT', 'project-config'));
  });
}

test('refuses when a system, home or project settings entry cannot be checked', (t) => {
  const { options, system } = fixture(t);
  fs.mkdirSync(path.join(options.cwd, '.codex'));
  const template = Buffer.from('approved', 'utf8');
  const homeConfig = path.join(options.codexHome, 'config.toml');
  write(homeConfig, template);
  options.homeConfigTemplate = template;
  const lstatSync = fs.lstatSync;
  const accessError = Object.assign(new Error('Private filesystem diagnostic.'), { code: 'EACCES' });
  for (const [file, reason, which] of [
    [path.join(system, 'requirements.toml'), 'SYSTEM', 'system-requirements'],
    [path.join(options.codexHome, '.env'), 'HOME', 'home-dotenv'],
    [path.join(options.cwd, '.codex', 'config.toml'), 'PROJECT', 'project-config'],
  ]) {
    const mock = t.mock.method(fs, 'lstatSync', (candidate, ...args) => {
      if (candidate === file) throw accessError;
      return lstatSync(candidate, ...args);
    });
    assert.throws(() => checkCodexTargetSettings(options), refusal(reason, which));
    mock.mock.restore();
  }
  const readFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (candidate, ...args) => {
    if (candidate === homeConfig) throw accessError;
    return readFileSync(candidate, ...args);
  });
  assert.throws(() => checkCodexTargetSettings(options), {
    ...refusal('HOME', 'home-config'), message: 'A Codex home settings check failed.',
  });
});

test('refuses relative, linked and out-of-repository input paths', (t) => {
  const { options, root } = fixture(t);
  for (const [key, which] of [['codexHome', 'codex-home'], ['cwd', 'cwd'], ['repositoryRoot', 'repository-root']]) {
    assert.throws(() => checkCodexTargetSettings({ ...options, [key]: 'relative' }), refusal('PATH', which));
    const link = path.join(root, `${key}-link`);
    fs.symlinkSync(options[key], link, 'junction');
    assert.throws(() => checkCodexTargetSettings({ ...options, [key]: `${link}${path.sep}` }), refusal('PATH', which));
  }
  const sibling = `${options.repositoryRoot}-sibling`;
  fs.mkdirSync(sibling);
  assert.throws(() => checkCodexTargetSettings({ ...options, cwd: sibling }), refusal('PATH', 'cwd'));
  const viaLink = `${path.join(root, 'repositoryRoot-link')}${path.sep}one${path.sep}two`;
  assert.throws(() => checkCodexTargetSettings({ ...options, cwd: viaLink }), refusal('PATH', 'cwd'));
});

test('accepts only a confirmed direct system proxy', (t) => {
  const { options } = fixture(t);
  for (const systemProxy of ['unknown', 'configured', undefined, 'DIRECT']) {
    assert.throws(() => checkCodexTargetSettings({ ...options, systemProxy }), refusal('PROXY', 'system-proxy'));
  }
});

test('the offline settings module has no process-launch or network imports', () => {
  const source = fs.readFileSync(new URL('../src/home/lib/codex-target-settings.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /['"](?:node:)?(?:child_process|net|http|https)(?:\/[^'"]*)?['"]/);
});
