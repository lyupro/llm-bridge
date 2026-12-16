/**
 * Redirects the account folders of a launched test process into a private profile (OW-098 D47).
 *
 * Account state ignores LLM_BRIDGE_HOME on purpose, so a test that starts the real launcher would
 * otherwise write into the operator's own profile. The package itself carries no switch for this:
 * a variable that moves the store would also let an ordinary process split it.
 */
import childProcess from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { strictlyInside } from './account-home.mjs';

function canonicalDirectory(value, label) {
  const fail = (reason) => new Error(`Account profile preload: ${label} ${reason}`);
  if (!value || !path.isAbsolute(value)) throw fail('must be an absolute path');
  let real;
  let directory;
  try {
    real = realpathSync.native(value);
    directory = statSync(real).isDirectory();
  } catch (error) {
    throw fail(`must be an existing directory (${error.code})`);
  }
  if (!directory) throw fail('must be an existing directory');
  if (real !== value) throw fail('must be canonical (links, junctions and aliases are refused)');
  return real;
}

const preload = new URL(import.meta.url);
const root = canonicalDirectory(preload.searchParams.get('root'), 'suite temporary root');
const profile = canonicalDirectory(preload.searchParams.get('profile'), 'private profile');
if (!strictlyInside(root, profile)) {
  throw new Error('Account profile preload: private profile must be strictly inside the suite temporary root');
}

const repositoryResolver = fileURLToPath(new URL('../../src/home/lib/brand-home.mjs', preload));
const optionPositions = {
  resolveAccountStateDir: 1,
  resolveSandboxSetupRoot: 0,
  resolveOccupancyRoot: 0,
};
const accountHomeURL = new URL('./account-home.mjs', import.meta.url).href;
const originalURLs = new Map();
const require = createRequire(import.meta.url);
let inspectingFile;

function isInstalledResolver(file) {
  const library = path.dirname(file);
  return path.basename(file) === 'brand-home.mjs' && path.basename(library) === 'lib'
    && strictlyInside(root, path.dirname(library))
    && statSync(path.join(library, 'run-codex.mjs'), { throwIfNoEntry: false })?.isFile();
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (!resolved.url.startsWith('file:') || originalURLs.get(context.parentURL) === resolved.url) {
      return resolved;
    }
    const file = fileURLToPath(resolved.url);
    if (file === inspectingFile || (file !== repositoryResolver && !isInstalledResolver(file))) {
      return resolved;
    }
    const url = `llm-bridge-test-account-root:${resolved.url}`;
    originalURLs.set(url, resolved.url);
    return { ...resolved, url };
  },
  load(url, context, nextLoad) {
    const originalURL = originalURLs.get(url);
    if (!originalURL) return nextLoad(url, context);

    // The resolver and its dependencies are synchronous ESM. Inspect the namespace so a
    // wrapper never adds an export that is absent from this version of the home image.
    const previousFile = inspectingFile;
    inspectingFile = fileURLToPath(originalURL);
    let original;
    try {
      original = require(inspectingFile);
    } finally {
      inspectingFile = previousFile;
    }
    const wrappers = Object.entries(optionPositions)
      .filter(([name]) => typeof original[name] === 'function')
      .map(([name, index]) => `export const ${name} = wrap(original.${name}, ${index});`);
    if (Object.hasOwn(original, 'default')) {
      wrappers.push(`export { default } from ${JSON.stringify(originalURL)};`);
    }
    const source = `
      import * as original from ${JSON.stringify(originalURL)};
      export * from ${JSON.stringify(originalURL)};
      import { testAccountHome } from ${JSON.stringify(accountHomeURL)};
      function wrap(resolve, index) {
        return (...args) => {
          const options = args[index];
          if (options !== null && options?.userHomedir === undefined) {
            args[index] = { ...options, userHomedir: testAccountHome(${JSON.stringify(root)}, ${JSON.stringify(profile)}) };
          }
          return resolve(...args);
        };
      }
      ${wrappers.join('\n')}
    `;
    return { format: 'module', shortCircuit: true, source };
  },
});

const spawn = childProcess.spawn;
childProcess.spawn = function (...parameters) {
  const [command, args] = parameters;
  // The launcher supplies fresh argv for its D47 worker, even with a preloaded parent.
  if (command === process.execPath && Array.isArray(args) && args.length === 3
      && typeof args[0] === 'string' && path.isAbsolute(args[0])
      && path.basename(args[0]) === 'run-codex.mjs' && args[1] === '--worker'
      && typeof args[2] === 'string') {
    parameters[1] = ['--import', preload.href, ...args];
  }
  return Reflect.apply(spawn, this, parameters);
};
syncBuiltinESMExports();
