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

function subcommandIndex(args) {
  let command = 0;
  const optionsWithValue = ['-c', '-C', '--config-env', '--git-dir', '--work-tree',
    '--namespace', '--super-prefix', '--attr-source'];
  while (args[command]?.startsWith('-')) {
    command += optionsWithValue.includes(args[command]) ? 2 : 1;
  }
  return command;
}

function disableDiffDrivers(args, command) {
  const subcommand = args[command];
  if (!['diff', 'show', 'log'].includes(subcommand)) return args;

  // Plan_85 D25: Git treats an empty diff.external as an executable name.
  const flags = subcommand === 'diff' ? ['--no-ext-diff', '--no-textconv'] : ['--no-textconv'];
  return [...args.slice(0, command + 1), ...flags, ...args.slice(command + 1)];
}

function protectSubmodules(args, subcommand) {
  const status = subcommand === 'status';
  const boundary = args.findIndex((arg) => arg === '--' || arg === '--end-of-options');
  const options = args.slice(0, boundary === -1 ? args.length : boundary);
  const operands = boundary === -1 ? [] : args.slice(boundary);
  const flags = status ? ['--ignore-submodules=dirty'] : ['--submodule=short', '--ignore-submodules=dirty'];

  // Plan_85 D27: discard caller overrides so even implicit pathspecs can use the safe options.
  const safe = [];
  for (let arg of options) {
    const option = arg.split('=', 1)[0];
    if (/^--(?:no-)?(?:ignore-submodules|submodule)$/.test(option)) continue;
    if (status) {
      if (option.startsWith('--v') && '--verbose'.startsWith(option)) continue;
      const positive = option.replace(/^--no-/, '--');
      if (positive.startsWith('--ignore-') && '--ignore-submodules'.startsWith(positive)) continue;
      arg = arg.replace(/^-[sbzv]+/, (group) => group.replaceAll('v', ''));
      if (arg === '-' && option !== '-') continue;
    }
    safe.push(arg);
  }

  // Git's diff and revision parsers reject options after a path given without `--`.
  const last = safe.at(-1);
  if (!status && boundary === -1 && last !== undefined && (last === '-' || !last.startsWith('-'))) {
    return [...flags, ...safe];
  }
  return [...safe, ...flags, ...operands];
}

function filterOverrides(result) {
  if (result.error) throw result.error;
  if (result.status === 1 && result.stdout.length === 0) return [];
  if (result.status !== 0) {
    throw new Error(`git config could not list filter drivers: ${result.stderr.toString('utf8').trim()}`);
  }

  // Plan_85 D25: preserve subsection names byte for byte and leave filter commands empty.
  const keys = new TextDecoder('utf-8', { fatal: true }).decode(result.stdout).split('\0');
  const drivers = new Set();
  for (const key of keys) {
    const lastDot = key.lastIndexOf('.');
    if (lastDot < 'filter.'.length) continue;
    const name = key.slice('filter.'.length, lastDot);
    if (name.includes('=')) throw new Error(`Filter driver ${JSON.stringify(name)} cannot be expressed with -c`);
    drivers.add(`filter.${name}`);
  }
  return [...drivers].flatMap((key) => [
    '-c', `${key}.clean=`, '-c', `${key}.smudge=`,
    '-c', `${key}.process=`, '-c', `${key}.required=false`,
  ]);
}

function failedGit(code, message, cause) {
  return {
    pid: 0,
    output: null,
    stdout: null,
    stderr: null,
    status: null,
    signal: null,
    error: Object.assign(new Error(message, { cause }), { code }),
  };
}

export function runGit(repo, args, options = {}) {
  const { env = process.env, encoding = 'utf8', maxBuffer, input, timeout } = options;
  const executable = gitExecutable(env);
  if (!executable) return failedGit('ENOENT', 'spawnSync git ENOENT');

  const safeEnv = gitEnv(env);
  const deadline = timeout > 0 ? performance.now() + timeout : null;
  const invoke = (gitCommand, spawnOptions) => {
    const remaining = deadline === null ? timeout : Math.ceil(deadline - performance.now());
    if (deadline !== null && remaining <= 0) return failedGit('ETIMEDOUT', 'Git execution timed out');
    return spawnSync(executable, gitArgs(repo, gitCommand), {
      ...spawnOptions,
      ...(remaining === undefined ? {} : { timeout: remaining, killSignal: 'SIGKILL' }),
      windowsHide: true,
      env: safeEnv,
    });
  };

  const command = subcommandIndex(args);
  const subcommand = args[command];
  let protectedArgs = args;
  if (['status', 'diff', 'show', 'log'].includes(subcommand)) {
    const leading = args.slice(0, command);
    const submoduleConfig = subcommand === 'status' ? 'status.submoduleSummary=false' : 'diff.submodule=short';
    try {
      const config = invoke([...leading, 'config', '--name-only', '-z', '--get-regexp', '^filter\\.'],
        { encoding: 'buffer' });
      const overrides = filterOverrides(config);
      const policy = protectSubmodules(args.slice(command + 1), subcommand);
      const invocation = disableDiffDrivers([subcommand, ...policy], 0);
      protectedArgs = [...leading, ...overrides, '-c', submoduleConfig, ...invocation];
    } catch (cause) {
      return failedGit('EGITFILTER', `Cannot disable Git filters: ${cause.message}`, cause);
    }
  }
  return invoke(protectedArgs, { encoding, maxBuffer, input });
}
