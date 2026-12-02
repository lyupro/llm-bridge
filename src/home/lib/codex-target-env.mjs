/** Builds the environment a carded Codex child receives from a fixed profile. */
import path from 'node:path';

const PROFILE_KEYS = ['schema', 'id', 'names', 'path_dirs', 'set'];
const RESERVED = new Set([
  'PATH', 'CODEX_HOME', 'PYTHONUTF8',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'WS_PROXY', 'WSS_PROXY',
]);
const DENIED_PREFIXES = [
  'OPENAI_', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'CODEX_CA_CERTIFICATE', 'CODEX_OSS_',
  'CODEX_REFRESH_TOKEN_URL_OVERRIDE', 'CODEX_REVOKE_TOKEN_URL_OVERRIDE', 'CODEX_APP_SERVER_LOGIN_CLIENT_ID',
];

function refuse(code, message) {
  throw Object.assign(new Error(message), { code: `ECODEXENV_${code}` });
}

function invalidProfile() {
  refuse('PROFILE', 'Invalid Codex child environment profile.');
}

function isRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function checkName(name) {
  if (typeof name !== 'string' || !name.length || /[=\0]/.test(name)) invalidProfile();
  const upper = name.toUpperCase();
  if (RESERVED.has(upper) || DENIED_PREFIXES.some((prefix) => upper.startsWith(prefix))) invalidProfile();
  return upper;
}

function isEnvValue(value) {
  return typeof value === 'string' && !value.includes('\0');
}

export function buildCodexTargetEnv({ inherited, profile, codexHome, platform = process.platform }) {
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path.posix;
  const keyOf = (name) => windows ? name.toUpperCase() : name;
  const absolute = (value) => isEnvValue(value) && paths.isAbsolute(value) &&
    (!windows || paths.parse(value).root.length > 1);
  if (!isRecord(profile) || Reflect.ownKeys(profile).length !== PROFILE_KEYS.length ||
      !PROFILE_KEYS.every((key) => Object.hasOwn(profile, key)) || profile.schema !== 1 ||
      typeof profile.id !== 'string' || !profile.id.length || !Array.isArray(profile.names) ||
      !Array.isArray(profile.path_dirs) || !isRecord(profile.set) || !absolute(codexHome)) {
    invalidProfile();
  }
  if (inherited === null || typeof inherited !== 'object' || Array.isArray(inherited)) {
    refuse('INHERITED', 'Invalid inherited Codex child environment.');
  }
  for (const directory of profile.path_dirs) {
    if (!absolute(directory) || directory.includes(paths.delimiter)) invalidProfile();
  }

  const names = new Map();
  for (const name of profile.names) {
    const upper = checkName(name);
    if (upper === 'CODEX_MANAGED_PACKAGE_ROOT' || upper.startsWith('CODEX_MANAGED_BY_')) invalidProfile();
    const key = keyOf(name);
    if (names.has(key) && names.get(key) !== name) invalidProfile();
    names.set(key, name);
  }

  const fixed = [];
  const spellings = new Map(names);
  let hasLauncherMarker = false;
  for (const name of Reflect.ownKeys(profile.set)) {
    const upper = checkName(name);
    const key = keyOf(name);
    const value = profile.set[name];
    if (!isEnvValue(value) || (spellings.has(key) && spellings.get(key) !== name)) invalidProfile();
    if (upper.startsWith('CODEX_MANAGED_BY_')) {
      if (hasLauncherMarker || upper === 'CODEX_MANAGED_BY_') invalidProfile();
      hasLauncherMarker = true;
    }
    spellings.set(key, name);
    fixed.push([name, value]);
  }

  const values = new Map();
  for (const name of Object.keys(inherited)) {
    const key = keyOf(name);
    if (!names.has(key)) continue;
    const value = inherited[name];
    if (values.has(key) && values.get(key) !== value) {
      refuse('ALIAS', 'An allowed Codex child environment variable has conflicting spellings.');
    }
    if (!isEnvValue(value)) refuse('INHERITED', 'Invalid inherited Codex child environment.');
    values.set(key, value);
  }

  const entries = [];
  for (const [key, name] of names) {
    if (values.has(key)) entries.push([name, values.get(key)]);
  }
  return Object.freeze(Object.fromEntries([
    ...entries, ['PATH', profile.path_dirs.join(paths.delimiter)], ['CODEX_HOME', codexHome],
    ['PYTHONUTF8', '1'], ...fixed,
  ]));
}
