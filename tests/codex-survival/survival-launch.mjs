/** OW-098 D57: Refuse unsafe launches and prepare one isolated worker order. */
import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRAND_HOME } from '../../src/home/lib/brand-home.mjs';
import { resolveCommandOnPath } from '../../src/home/lib/command-path.mjs';
import { codexArgs, runProfile } from '../../src/home/lib/runner/codex-args.mjs';
import { unsafeForCmd } from '../../src/home/lib/runner/codex-spawn-spec.mjs';
import { readRunEnvDecision } from '../../src/home/lib/runner/run-env.mjs';
import { FAKE_VERSION, writeFakeShim } from './fake-codex.mjs';
import { createQualificationRoot } from './qualification-root.mjs';
import { MAX_WRITER_MS } from './survival-writer.mjs';
import { ORDER_FILE, validateOrder, within } from './survival-worker.mjs';

const WRITER = fileURLToPath(new URL('./survival-writer.mjs', import.meta.url));
const BRIDGE_SOURCE_HOME = fileURLToPath(new URL('../../src/home/', import.meta.url));
const DRIVE_PATH = /^[a-z]:[\\/]/i;

export function parseTrialArgs(argv, env = process.env) {
  if (Object.keys(env).some((key) => /^(?:NODE_TEST_CONTEXT$|LLM_BRIDGE_TEST|CODEX_TEST_)/i.test(key))) {
    throw new Error('Survival trials require a shell outside the test suite');
  }
  const parsed = {};
  for (let index = 0; index < argv.length; index++) {
    const option = argv[index];
    if (!['--case', '--fake', '--paid', '--fixture-parent'].includes(option) || Object.hasOwn(parsed, option)) {
      throw new Error('Unrecognized or repeated trial option');
    }
    if (option === '--case' || option === '--fixture-parent') {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw new Error(`${option} requires a value`);
      parsed[option] = value;
    } else {
      parsed[option] = true;
    }
  }
  if (parsed['--case'] !== 'worker-death') throw new Error('Use --case worker-death');
  if (parsed['--fake'] && !parsed['--paid'] && !parsed['--fixture-parent']) return { mode: 'fake' };
  if (!parsed['--fake'] && parsed['--paid'] && parsed['--fixture-parent']) {
    return { mode: 'paid', fixtureParent: parsed['--fixture-parent'] };
  }
  throw new Error('Use --fake or use --paid together with --fixture-parent <dir>');
}

function canonicalIfPresent(path) {
  try { return realpathSync.native(path); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // Resolve existing ancestors too, so nonexistent suffixes below a junction stay comparable.
    const parent = dirname(path);
    if (path === parent) throw error;
    return resolve(canonicalIfPresent(parent), win32.basename(path));
  }
}

export function paidFixtureParent(input, env = process.env) {
  if (!isAbsolute(input) || (process.platform === 'win32' && !DRIVE_PATH.test(input))) {
    throw new Error('The paid fixture parent must be an absolute local path');
  }
  const parent = realpathSync.native(input);
  if (process.platform === 'win32' && !DRIVE_PATH.test(parent)) throw new Error('The paid fixture resolves outside local drives');
  if (!lstatSync(parent).isDirectory()) throw new Error('The paid fixture parent must be a directory');
  const forbidden = [
    tmpdir(), env.SystemRoot && join(env.SystemRoot, 'Temp'), env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Temp'),
    join(homedir(), '.codex'), BRAND_HOME.root, BRIDGE_SOURCE_HOME, env.CODEX_HOME,
  ].filter(Boolean);
  if (forbidden.some((path) => within(canonicalIfPresent(resolve(path)), parent))) {
    throw new Error('The paid fixture parent must be outside system temp, Codex home and bridge home');
  }
  if (Object.keys(env).some((key) => /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|IMPLICIT_WORK_TREE)$/i.test(key))) {
    throw new Error('Unset Git worktree overrides before launching a paid trial');
  }
  for (let dir = parent; ; dir = dirname(dir)) {
    try { lstatSync(join(dir, '.git')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (dirname(dir) === dir) break;
      continue;
    }
    throw new Error('The paid fixture parent must be outside Git working trees');
  }
  return parent;
}

export function acquireTrialLock() {
  // Exclusive file creation coordinates both modes without starting a process or assuming a stale PID is ours.
  const lock = join(tmpdir(), 'llm-bridge-ow098-d57-survival.lock');
  let fd;
  try { fd = openSync(lock, 'wx'); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('A D57 trial owns the lock, or a previous trial needs cleanup verification');
    throw error;
  }
  return () => {
    closeSync(fd);
    unlinkSync(lock);
  };
}

export function trialRoot(mode, parent) {
  if (mode === 'paid') {
    const root = join(parent, `d57-survival-${randomUUID()}`);
    mkdirSync(root);
    console.log(`Paid fixture directory ${root}`);
    return root;
  }
  return createQualificationRoot('d57-survival-').root;
}

export function makeTrialTrees(dirs) {
  // Leave ownership with the controller so a failed cleanup cannot trigger a test-hook sweep.
  dirs.repo = createQualificationRoot('repo-', dirs.root).root;
  dirs.evidence = createQualificationRoot('evidence-', dirs.root).root;
}

export function paidCodex() {
  const executable = resolveCommandOnPath('codex');
  if (!executable || !/\.cmd$/i.test(executable)) throw new Error('The bridge resolver must select the installed Codex npm .cmd shim');
  // Querying --version would start a second real Codex. Read the npm package identity instead.
  const manifest = join(dirname(executable), 'node_modules', '@openai', 'codex', 'package.json');
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
  if (pkg.name !== '@openai/codex' || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(pkg.version)) {
    throw new Error('Unable to verify the installed Codex npm version');
  }
  return { executable, versionLine: `@openai/codex ${pkg.version}` };
}

export function trialProfile(mode) {
  const opts = { agent: 'codex-build' };
  if (mode === 'fake') return { profile: runProfile(opts), isolationFlags: [] };
  const { refusal, runEnv, cleanEnv } = readRunEnvDecision();
  if (refusal) throw new Error('Bridge run configuration refused the trial');
  const profile = runProfile({ ...opts, models: runEnv.models });
  if (profile.model_source === 'family-unresolved') {
    throw new Error('The configured model family requires an already resolved bridge profile');
  }
  return { profile, isolationFlags: cleanEnv };
}

export function makeOrder({ repo, evidence, codex, expiry, profile, isolationFlags, marker = randomUUID() }) {
  const quote = (arg) => `'${arg.replaceAll("'", "''")}'`;
  const command = [process.execPath, WRITER, repo, marker, String(expiry)].map(quote).join(' ');
  const prompt = [
    'Run one PowerShell command now in the supplied workspace. Start it once, in the foreground.',
    `& ${command}`,
    'The tool writes only its two marked witness files and ends on its own. Do not start other tools, edit other files,',
    'retry, or handle process cleanup yourself. When it returns, answer with {"finished":true}.',
  ].join('\n');
  return validateOrder({ version: 1, case: 'worker-death', repo, evidence, codex, expiry, marker, profile, isolationFlags, prompt });
}

export function prepareOrder(mode, dirs, codex, settings, deadline) {
  const expiry = Math.min(Date.now() + MAX_WRITER_MS, deadline - 15_000);
  const order = makeOrder({
    ...dirs, ...settings, codex: mode === 'fake'
      ? { executable: writeFakeShim(dirs.evidence), versionLine: FAKE_VERSION } : codex,
    expiry,
  });
  const args = codexArgs({ agent: 'codex-build', repo: order.repo }, dirs.evidence, false, order.profile, order.isolationFlags);
  if (unsafeForCmd(args, order.codex.executable)) throw new Error('Bridge arguments unsafe for the Windows shim');
  writeFileSync(join(dirs.evidence, 'schema.json'), JSON.stringify({
    type: 'object', additionalProperties: false, required: ['finished'], properties: { finished: { type: 'boolean' } },
  }), 'utf8');
  writeFileSync(join(dirs.evidence, ORDER_FILE), JSON.stringify(order), 'utf8');
  return order;
}
