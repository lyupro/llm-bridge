/** Checks offline that no setting Codex would read can redirect a carded launch. */
import fs from 'node:fs';
import path from 'node:path';

const MESSAGES = {
  SYSTEM: 'A Codex system settings check failed.',
  HOME: 'A Codex home settings check failed.',
  PROJECT: 'A Codex project settings check failed.',
  PROXY: 'The system proxy is not confirmed to be direct.',
  PATH: 'A Codex settings path is invalid, unreadable, or linked.',
};

function refuse(reason, which) {
  throw Object.assign(new Error(MESSAGES[reason]), { code: `ECODEXSETTINGS_${reason}`, which });
}

function isAbsolute(directory) {
  return typeof directory === 'string' && !directory.includes('\0') && path.isAbsolute(directory) &&
    (process.platform !== 'win32' || path.parse(directory).root.length > 1);
}

function optionalStat(file, reason, which) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    refuse(reason, which);
  }
}

function checkDirectory(directory, reason, which, followLinks = false) {
  let stat = optionalStat(directory, reason, which);
  if (!stat) return false;
  if (followLinks && stat.isSymbolicLink()) {
    try {
      stat = fs.statSync(directory);
    } catch {
      refuse(reason, which);
    }
  }
  if (!stat.isDirectory()) refuse(reason, which);
  return true;
}

function checkDirectoryPath(directory, reason, which, followLinks = false) {
  const { root } = path.parse(directory);
  const separators = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
  let prefix = root;
  let exists = true;
  // Plan_85 D11 requires checking each prefix before normalizing away any dot segments.
  for (const segment of directory.slice(root.length).split(separators).filter(Boolean)) {
    prefix = path.join(prefix, segment);
    exists = checkDirectory(prefix, reason, which, followLinks);
  }
  return exists;
}

function inputPath(directory, which) {
  if (!isAbsolute(directory)) refuse('PATH', which);
  checkDirectoryPath(directory, 'PATH', which);
  return path.resolve(directory);
}

function checkHome(codexHome, template) {
  for (const [name, which] of [['.env', 'home-dotenv'], ['managed_config.toml', 'home-managed-config']]) {
    if (optionalStat(path.join(codexHome, name), 'HOME', which)) refuse('HOME', which);
  }
  const which = 'home-config';
  if (template !== null && !Buffer.isBuffer(template)) refuse('HOME', which);
  const file = path.join(codexHome, 'config.toml');
  const stat = optionalStat(file, 'HOME', which);
  if (!stat) return 'absent';
  if (!stat.isFile() || template === null) refuse('HOME', which);
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch {
    refuse('HOME', which);
  }
  if (!bytes.equals(template)) refuse('HOME', which);
  return 'template';
}

export function checkCodexTargetSettings({
  codexHome, cwd, repositoryRoot, homeConfigTemplate, systemProxy, platform = process.platform, env = process.env,
}) {
  codexHome = inputPath(codexHome, 'codex-home');
  cwd = inputPath(cwd, 'cwd');
  repositoryRoot = inputPath(repositoryRoot, 'repository-root');
  const relative = path.relative(repositoryRoot, cwd);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) refuse('PATH', 'cwd');

  let systemFolder = '/etc/codex';
  if (platform === 'win32') {
    if (!isAbsolute(env?.ProgramData)) refuse('SYSTEM', 'system-program-data');
    systemFolder = `${env.ProgramData}${path.sep}OpenAI${path.sep}Codex`;
  }
  // Plan_85 checks /etc/codex even on systems where /etc is linked, such as macOS.
  if (checkDirectoryPath(systemFolder, 'SYSTEM', 'system-config', true)) {
    for (const [name, which] of [['config.toml', 'system-config'], ['requirements.toml', 'system-requirements']]) {
      if (optionalStat(path.join(systemFolder, name), 'SYSTEM', which)) refuse('SYSTEM', which);
    }
  }

  const homeConfig = checkHome(codexHome, homeConfigTemplate);
  for (let ancestor = cwd; ; ancestor = path.dirname(ancestor)) {
    const codexDir = path.join(ancestor, '.codex');
    const which = 'project-config';
    if (checkDirectory(codexDir, 'PROJECT', which, true) &&
        optionalStat(path.join(codexDir, 'config.toml'), 'PROJECT', which)) {
      refuse('PROJECT', which);
    }
    if (path.dirname(ancestor) === ancestor) break;
  }
  if (systemProxy !== 'direct') refuse('PROXY', 'system-proxy');
  return Object.freeze({ schema: 1, home_config: homeConfig, system_proxy: 'direct' });
}
