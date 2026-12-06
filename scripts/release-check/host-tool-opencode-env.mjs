/** Restricts the child environment to the disposable Plan_84 D9 rehearsal case. */
import path from 'node:path';

const inheritedKeys = [
  'PATH', 'PATHEXT', 'SystemRoot', 'windir', 'ComSpec', 'TEMP', 'TMP', 'USERPROFILE',
  'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE', 'OS',
];
const canonicalKeys = new Map(inheritedKeys.map((key) => [key.toUpperCase(), key]));
const rootKeys = {
  XDG_CONFIG_HOME: 'configHome',
  XDG_DATA_HOME: 'dataHome',
  XDG_CACHE_HOME: 'cacheHome',
  XDG_STATE_HOME: 'stateHome',
  OPENCODE_CONFIG: 'configPath',
  OPENCODE_TEST_HOME: 'home',
  HOST_TOOL_PROBE_CAPTURE_DIR: 'captureDir',
  HOST_TOOL_PROBE_CLI: 'stubCli',
};
const fixedValues = {
  OPENCODE_DISABLE_MODELS_FETCH: '1',
  OPENCODE_DISABLE_AUTOUPDATE: '1',
  OPENCODE_DISABLE_FREE_MODELS: '1',
  // Plan_84 journal 2026-12-06 ~23:12/~23:15 records Claude content leaking past XDG isolation.
  // Scout run 2026-12-06_230946_plan84-s4c3-claude-compat-20261206 identified these discovery switches.
  OPENCODE_DISABLE_CLAUDE_CODE: '1',
  OPENCODE_DISABLE_PROJECT_CONFIG: '1',
  OTEL_SDK_DISABLED: 'true',
  HOST_TOOL_PROBE_NODE: process.execPath,
};

export const REHEARSAL_ENV_KEYS = Object.freeze([
  ...inheritedKeys, ...Object.keys(rootKeys), ...Object.keys(fixedValues),
]);

export function rehearsalEnv(baseEnv, roots) {
  const env = {};
  for (const [name, value] of Object.entries(baseEnv)) {
    const key = canonicalKeys.get(name.toUpperCase());
    if (key && typeof value === 'string' && !Object.hasOwn(env, key)) env[key] = value;
  }
  for (const [key, name] of Object.entries(rootKeys)) {
    const value = roots[name];
    if (typeof value !== 'string' || !path.isAbsolute(value)) {
      throw new TypeError(`${name} must be an absolute case path`);
    }
    env[key] = value;
  }
  return Object.assign(env, fixedValues);
}
