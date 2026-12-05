/** Applies the shared Git execution policy required by Plan_85 D25. */
import { spawnSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';
import { envValue } from '../command-path.mjs';

// The executable name and null device follow the filesystem path loaded for this process.
const windows = path.sep === '\\';

export function gitExecutable(env = process.env) {
  for (const directory of (envValue(env, 'path') || '').split(path.delimiter)) {
    if (!path.isAbsolute(directory) || (windows && path.parse(directory).root.length === 1)) continue;
    const candidate = path.join(directory, windows ? 'git.exe' : 'git');
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // The next absolute PATH entry may contain an executable Git.
    }
  }
  return null;
}

export function gitEnv(env = process.env) {
  return {
    ...Object.fromEntries(Object.entries(env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
  };
}

export function gitArgs(repo, args) {
  return [
    '--no-pager',
    '-c', 'core.fsmonitor=false',
    '-c', `core.hooksPath=${windows ? 'NUL' : '/dev/null'}`,
    '-c', 'diff.external=',
    '-c', 'core.pager=cat',
    '-C', repo,
    ...args,
  ];
}

function disableExternalDiff(args) {
  let command = 0;
  const optionsWithValue = ['-c', '-C', '--config-env', '--git-dir', '--work-tree',
    '--namespace', '--super-prefix', '--attr-source'];
  while (args[command]?.startsWith('-')) {
    command += optionsWithValue.includes(args[command]) ? 2 : 1;
  }
  if (args[command] !== 'diff') return args;

  // Plan_85 D25: Git treats an empty diff.external as an executable name.
  return [...args.slice(0, command + 1), '--no-ext-diff', ...args.slice(command + 1)];
}

export function runGit(repo, args, options = {}) {
  const { env = process.env, maxBuffer, input } = options;
  const executable = gitExecutable(env);
  if (!executable) {
    return {
      pid: 0,
      output: null,
      stdout: null,
      stderr: null,
      status: null,
      signal: null,
      error: Object.assign(new Error('spawnSync git ENOENT'), { code: 'ENOENT' }),
    };
  }
  return spawnSync(executable, gitArgs(repo, disableExternalDiff(args)), {
    encoding: 'utf8',
    windowsHide: true,
    env: gitEnv(env),
    maxBuffer,
    input,
  });
}
