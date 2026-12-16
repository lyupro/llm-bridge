import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeHomeImage } from '../home-image.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { isolatedNodeArgs, makeAccountProfile } from './launch.mjs';

const resolver = new URL('../../src/home/lib/brand-home.mjs', import.meta.url);
const bin = fileURLToPath(new URL('../../bin/llm-bridge.mjs', import.meta.url));
const printFolder = `
  import { resolveSandboxSetupRoot } from ${JSON.stringify(resolver.href)};
  console.log(resolveSandboxSetupRoot());
`;
const evalArgs = (source) => ['--input-type=module', '-e', source];
const accountFolder = (profile) => path.join(profile, '.lyupro', '.llm-bridge', 'state', 'sandbox-setup');
const systemEnv = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => /^(systemroot|windir)$/i.test(name)));

function node(args, env = process.env) {
  const result = spawnSync(process.execPath, args, {
    env, encoding: 'utf8', windowsHide: true, timeout: 15_000,
  });
  assert.ifError(result.error);
  return result;
}

function output(args, env) {
  const result = node(args, env);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trimEnd();
}

test('an inline module resolves repository account state in the private profile', () => {
  const profile = makeAccountProfile();
  assert.equal(output(isolatedNodeArgs(profile, evalArgs(printFolder))), accountFolder(profile));
});

test('a script file resolves account state without redirecting an unrelated brand-home module', () => {
  const profile = makeAccountProfile();
  const library = path.join(makeTempTree('account-script-'), 'lib');
  fs.mkdirSync(library);
  const otherModule = path.join(library, 'brand-home.mjs');
  fs.writeFileSync(otherModule,
    'export function resolveSandboxSetupRoot(options) { return options?.userHomedir; }\n', 'utf8');
  const script = path.join(library, 'script.mjs');
  fs.writeFileSync(script, [
    "import assert from 'node:assert/strict';",
    "import { resolveSandboxSetupRoot as other } from './brand-home.mjs';",
    'assert.equal(other(), undefined);',
    printFolder,
  ].join('\n'), 'utf8');
  assert.equal(output(isolatedNodeArgs(profile, [script])), accountFolder(profile));
});

for (const stripEnvironment of [false, true]) {
  test('the CLI runner resolves installed account state' + (stripEnvironment ? ' with minimal env' : ''), async (t) => {
    const profile = makeAccountProfile();
    const home = await makeHomeImage(t);
    const runner = path.join(home, 'lib', 'run-codex.mjs');
    fs.writeFileSync(runner, `
      import { resolveSandboxSetupRoot } from './brand-home.mjs';
      export async function runCodexCommand() {
        console.log(JSON.stringify({
          folder: resolveSandboxSetupRoot(),
          hasSuiteEnv: Object.hasOwn(process.env, 'LLM_BRIDGE_TEST_TMP'),
        }));
        return 0;
      }
    `, 'utf8');
    const env = { ...(stripEnvironment ? systemEnv : process.env), LLM_BRIDGE_HOME: home };
    const args = isolatedNodeArgs(profile, [bin, 'run']);
    assert.deepEqual(JSON.parse(output(args, env)), {
      folder: accountFolder(profile), hasSuiteEnv: !stripEnvironment,
    });
  });
}

test('the detached worker inherits the same profile and other spawns keep their arguments', () => {
  const profile = makeAccountProfile();
  const directory = makeTempTree('account-worker-');
  const worker = path.join(directory, 'run-codex.mjs');
  const other = path.join(directory, 'other.mjs');
  fs.writeFileSync(worker, `
    import fs from 'node:fs';
    import { resolveSandboxSetupRoot } from ${JSON.stringify(resolver.href)};
    const [flag, runDir] = process.argv.slice(2);
    fs.writeFileSync('worker.json', JSON.stringify({
      folder: resolveSandboxSetupRoot(), flag, runDir,
      witness: process.env.ACCOUNT_WORKER_WITNESS, execArgv: process.execArgv,
    }), 'utf8');
  `, 'utf8');
  fs.writeFileSync(other, 'console.log(JSON.stringify({ argv: process.argv.slice(2), execArgv: process.execArgv }));\n', 'utf8');

  const workerArgs = [worker, '--worker', directory];
  const args = isolatedNodeArgs(profile, evalArgs(`
    import assert from 'node:assert/strict';
    import childProcess, { spawn } from 'node:child_process';
    import { once } from 'node:events';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { resolveSandboxSetupRoot } from ${JSON.stringify(resolver.href)};
    const workerArgs = Object.freeze(${JSON.stringify(workerArgs)});
    const detached = spawn(process.execPath, workerArgs, Object.freeze({
      detached: true, stdio: 'ignore', windowsHide: true, cwd: workerArgs[2],
      env: { ...process.env, ACCOUNT_WORKER_WITNESS: 'kept' },
    }));
    assert.deepEqual(await once(detached, 'exit'), [0, null]);
    const worker = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(directory, 'worker.json'))}, 'utf8'));

    const ordinaryArgs = ${JSON.stringify([other, '--worker', directory])};
    const ordinary = spawn(process.execPath, ordinaryArgs, { windowsHide: true });
    let stdout = '';
    ordinary.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    assert.deepEqual(await once(ordinary, 'close'), [0, null]);
    assert.deepEqual(JSON.parse(stdout), { argv: ordinaryArgs.slice(1), execArgv: [] });

    childProcess.spawn = () => 'test replacement';
    syncBuiltinESMExports();
    assert.equal(spawn(process.execPath, workerArgs), 'test replacement');
    console.log(JSON.stringify({ parent: resolveSandboxSetupRoot(), worker }));
  `));
  const { parent, worker: report } = JSON.parse(output(args, systemEnv));
  assert.equal(parent, accountFolder(profile));
  assert.deepEqual(report, {
    folder: parent, flag: '--worker', runDir: directory, witness: 'kept', execArgv: args.slice(0, 2),
  });
});

test('account resolver exports use the profile by default and all other exports retain identity', () => {
  const profile = makeAccountProfile();
  const baseline = makeAccountProfile();
  const override = makeAccountProfile();
  const fixture = path.join(makeTempTree('account-exports-'), 'original.cjs');
  // Load the original namespace before D47 installs the hook. A missed wrapper can
  // resolve against the baseline directory without consulting the operator's OS profile.
  fs.writeFileSync(fixture, `
    require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(baseline)} });
    globalThis.originalResolver = require(${JSON.stringify(fileURLToPath(resolver))});
  `, 'utf8');

  const source = `
    import assert from 'node:assert/strict';
    import path from 'node:path';
    import * as redirected from ${JSON.stringify(resolver.href)};
    const original = globalThis.originalResolver;
    const profile = ${JSON.stringify(profile)};
    const override = ${JSON.stringify(override)};
    assert.deepEqual(Object.keys(redirected), Object.keys(original));
    let accountExports = 0;
    for (const [name, value] of Object.entries(original)) {
      const options = { userHomedir: override };
      const positional = typeof value === 'function' && [[], ['probe']].find((args) => {
        try {
          const result = value(...args, options);
          return typeof result === 'string' && result.startsWith(override + path.sep);
        } catch (error) {
          if (!(error instanceof TypeError)) throw error;
          return false;
        }
      });
      if (!positional) {
        assert.equal(redirected[name], value, name);
        continue;
      }
      accountExports++;
      const expected = value(...positional, { userHomedir: profile });
      assert.equal(redirected[name](...positional), expected, name);
      assert.equal(redirected[name](...positional, { userHomedir: undefined }), expected, name);
      assert.equal(redirected[name](...positional, options), value(...positional, options), name);
    }
    assert.ok(accountExports >= 2);
  `;
  output(isolatedNodeArgs(profile, ['--require', fixture, ...evalArgs(source)]));
});

function assertRefused(profile, root, diagnostic) {
  const preload = new URL('./preload.mjs', import.meta.url);
  if (profile !== undefined) preload.searchParams.set('profile', profile);
  preload.searchParams.set('root', root);
  const result = node(['--import', preload.href, ...evalArgs('console.log("entry executed")')], systemEnv);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Account profile preload/);
  assert.match(result.stderr, diagnostic);
}

test('the preload refuses missing, relative, outside and suite-root profiles', () => {
  const root = makeAccountProfile();
  assertRefused(undefined, root, /must be an absolute path/);
  assertRefused(path.join(root, 'missing'), root, /must be an existing directory/);
  assertRefused('relative', root, /must be an absolute path/);
  assertRefused(makeAccountProfile(), root, /must be strictly inside/);
  assertRefused(root, root, /must be strictly inside/);
});

test('the preload refuses a link even when it points inside the suite root', (t) => {
  const root = makeAccountProfile();
  const target = path.join(root, 'target');
  const link = path.join(root, 'link');
  fs.mkdirSync(target);
  try {
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (!['EACCES', 'EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
    t.skip('Host cannot create a directory link: ' + error.code);
    return;
  }
  assertRefused(link, root, /must be canonical/);
});
