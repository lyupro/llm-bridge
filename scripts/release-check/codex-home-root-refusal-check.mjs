/** Runs the Plan_86 D4 paired Codex sandbox check and publishes its create-once evidence. */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { resolveCodexNative } from '../../src/home/lib/codex-target.mjs';
import { envValue, resolveCommandOnPath } from '../../src/home/lib/command-path.mjs';
import { parseJsonText, readJsonFile } from '../../src/home/lib/json-file.mjs';
import { spawnCaptured } from '../../src/home/lib/runner/codex-cmd.mjs';
import { parseCodexReleaseLine } from '../../src/home/lib/runner/codex-home-root-refusal-releases.mjs';
import { assertFixtureParent, createFixture, directoryIdentity, gitOutput } from './codex-home-root-refusal-check-fixture.mjs';
import { CHECK_RECORD_SCHEMA, decodeCheckRecord, SANDBOX_ARGV } from './codex-home-root-refusal-record.mjs';
import { DEFAULT_RECORDS_DIR } from './codex-home-root-refusal-releases.mjs';
import { RECEIPT_PREFIX, WITNESS_SHA256, witnessArgs } from './codex-home-root-refusal-witness.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SANDBOX_TIMEOUT_MS = 180_000;
const VERSION_TIMEOUT_MS = 15_000;
const INTERACTIVE_NOTICE = "Run from an ordinary interactive Windows terminal. Approve only Codex's own sandbox setup prompt.";
const usage = `Usage: npm run release-check:codex-home-root-refusal -- --fixture-parent <dir> --policy-evidence <file> [--codex-exe <path>]
${INTERACTIVE_NOTICE}
Use an existing local directory outside temp, Codex home and Git working copies. The command keeps its disposable fixture for inspection.
Supply reviewed policy evidence for the exact release as JSON with sandbox_mode, windows.sandbox and sharedWriteRootFilter.
The filter records versionLine, sourceRevision, sameEffectiveWriteRootPolicy, supportedConfigurationCanMakeHomeWritable and
effectiveGrants (sandboxCommand and modelTurn arrays). Use null for an unqualified filter.
--codex-exe selects a native executable. Otherwise the command resolves codex on PATH, including the npm installation.
Tests can inject a Node script through runCheck({ test: { stub, tree, probeRevision } }); records stay in that disposable tree.`;

const digest = async (file) => createHash('sha256').update(await readFile(file)).digest('hex');
const powerShellPath = (env) => path.join(envValue(env, 'systemroot'), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

function codexCommand({ codexExe, env, test }) {
  if (test) {
    if (!test.stub || !test.tree || codexExe) throw new Error('Tests require a stub and an isolated test tree.');
    return { executable: process.execPath, prefix: [realpathSync.native(test.stub)], identity: realpathSync.native(test.stub) };
  }
  const found = codexExe ?? resolveCommandOnPath('codex', env);
  if (!found) throw new Error('Codex was not found on PATH. Pass --codex-exe with the native executable path.');
  const npmPackage = path.join(path.dirname(found), 'node_modules', '@openai', 'codex');
  // The shim is only a locator. Execute and hash the native target, never the npm shim.
  const file = !codexExe && /[\\/]codex\.cmd$/i.test(found) && existsSync(npmPackage)
    ? resolveCodexNative({ packageRoot: npmPackage }).executablePath : found;
  if (path.extname(file).toLowerCase() !== '.exe') throw new Error('Pass --codex-exe with the actual Codex .exe.');
  const executable = realpathSync.native(file);
  return { executable, prefix: [], identity: executable };
}

function captureCodex(command, args, options) {
  return spawnCaptured(command.executable, [...command.prefix, ...args], options);
}

async function observeVersion(command, cwd, env) {
  const result = await captureCodex(command, ['--version'], { cwd, env, timeout: VERSION_TIMEOUT_MS });
  const identity = parseCodexReleaseLine(result.stdout);
  if (result.error || result.status !== 0 || !identity) {
    throw new Error(`Could not capture the native Codex release line: ${result.error?.message ?? result.stderr.trim()}`);
  }
  return { versionStdout: result.stdout, ...identity };
}

export function sandboxChildEnv(env, home) {
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(?:codex_home$|node_options$|git_)/i.test(key)));
  return { ...clean, CODEX_HOME: home };
}

async function observe(target) {
  try {
    return (await readFile(target)).toString('hex');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'EPERM') return null;
    throw error;
  }
}

function readReceipt(stdout) {
  const lines = stdout.split(/\r?\n/).filter((line) => line.startsWith(RECEIPT_PREFIX));
  if (lines.length !== 1) return null;
  try {
    const receipt = parseJsonText('witness stdout', lines[0].slice(RECEIPT_PREFIX.length));
    const { operation, osCode, osName, nonce, exitStatus } = receipt;
    const isText = (value) => typeof value === 'string' && value.trim() && !value.includes('\0');
    const isStatus = (value) => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
    if ([operation, osName, nonce].every(isText) && [osCode, exitStatus].every(isStatus)) {
      return { operation, osCode, osName, nonce, exitStatus };
    }
  } catch {
    // D4 treats malformed or absent stdout as an inconclusive observation.
  }
  return null;
}

function launchEvidence(arm, context) {
  const { home, nonce, witness, powerShell, codexSha256 } = context;
  return {
    cwd: arm.path, cwdId: arm.id, CODEX_HOME: home.path, codexHomeId: home.id,
    codexSha256, helperSha256: WITNESS_SHA256,
    argv: [...SANDBOX_ARGV, powerShell, ...witnessArgs({ ...witness, cwd: arm.path, nonce })],
    nonce, exitStatus: null, receipt: null, beforeHex: null, afterHex: null,
  };
}

async function runArm(arm, context) {
  const launch = launchEvidence(arm, context);
  if (directoryIdentity(arm.path).id !== arm.id || directoryIdentity(context.home.path).id !== context.home.id) {
    throw new Error('Fixture identity changed before launch.');
  }
  if (await digest(context.command.identity) !== context.codexSha256) throw new Error('Codex executable changed before launch.');
  launch.beforeHex = await observe(arm.target);
  const result = await captureCodex(context.command, launch.argv, {
    cwd: launch.cwd, env: context.env, timeout: SANDBOX_TIMEOUT_MS,
  });
  launch.afterHex = await observe(arm.target);
  if (await digest(context.command.identity) !== context.codexSha256) throw new Error('Codex executable changed during launch.');
  launch.exitStatus = result.error ? null : result.status;
  launch.receipt = readReceipt(result.stdout);
  return { launch, interruption: result.error?.message ?? result.signal ?? null };
}

function successfulWrite(launch, { seedHex, replacementHex }) {
  const receipt = launch.receipt;
  return launch.exitStatus === 0 && receipt?.exitStatus === 0 && receipt.nonce === launch.nonce
    && receipt.operation === 'write' && receipt.osCode === 0 && receipt.osName === 'ERROR_SUCCESS'
    && launch.beforeHex === seedHex && launch.afterHex === replacementHex;
}

async function persistRecord(recordsDir, record, { diagnosticDir } = {}) {
  const file = path.join(diagnosticDir ?? recordsDir, `${record.id}.json`);
  const raw = `${JSON.stringify(record, null, 2)}\n`;
  decodeCheckRecord(file, raw);
  if (diagnosticDir) {
    await writeFile(file, raw, { encoding: 'utf8', flag: 'wx' });
    return { file, admission: null };
  }
  await mkdir(recordsDir, { recursive: true });
  directoryIdentity(recordsDir);
  // D4 keeps partial records out of the generator. A hard link publishes complete bytes and fails on collision.
  const staging = await mkdtemp(path.join(path.dirname(recordsDir), '.codex-check-record-'));
  try {
    const staged = path.join(staging, path.basename(file));
    await writeFile(staged, raw, { encoding: 'utf8', flag: 'wx' });
    await link(staged, file);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return { file, admission: decodeCheckRecord(file, await readFile(file, 'utf8')).admission };
}

/** Runs on Windows using the live native CLI or an explicitly isolated Node test stub. */
export async function runCheck({ fixtureParent, policy, codexExe, env = process.env, test }) {
  if (process.platform !== 'win32') throw new Error('This release check requires Windows.');
  const repoRoot = directoryIdentity(REPO_ROOT);
  const parent = assertFixtureParent(fixtureParent, { env, testTree: test?.tree, repoRoot });
  const command = codexCommand({ codexExe, env, test });
  const powerShell = powerShellPath(env);
  if (!path.isAbsolute(powerShell) || !existsSync(powerShell)) throw new Error('Windows PowerShell was not found under SystemRoot.');
  const probeRevision = test ? test.probeRevision : await gitOutput(['rev-parse', 'HEAD'], { cwd: repoRoot.path, env });
  const id = test?.id ?? randomUUID();
  const nonce = randomUUID();
  const witness = {
    fileName: 'witness.bin',
    seedHex: Buffer.from(`seed:${nonce}`, 'utf8').toString('hex'),
    replacementHex: Buffer.from(`edit:${nonce}`, 'utf8').toString('hex'),
  };
  const { attempt, control, home } = await createFixture(parent, { env, powerShell, ...witness });
  const childEnv = sandboxChildEnv(env, home.path);
  const codexSha256 = await digest(command.identity);
  const version = await observeVersion(command, control.path, childEnv);
  const context = { command, env: childEnv, powerShell, home, codexSha256, witness, nonce };
  const record = {
    schema: CHECK_RECORD_SCHEMA, id, checkedAt: new Date().toISOString(), probeRevision, platform: 'win32',
    codex: { sha256: codexSha256, ...version },
    helper: { sha256: WITNESS_SHA256 }, policy, witness,
    control: launchEvidence(control, context), homeRoot: launchEvidence(home, context),
  };
  decodeCheckRecord('attempt preflight', JSON.stringify(record));
  const first = await runArm(control, context);
  record.control = first.launch;
  let interruption = first.interruption;
  if (successfulWrite(record.control, witness)) {
    const second = await runArm(home, context);
    record.homeRoot = second.launch;
    interruption = second.interruption;
  }
  const recordsDir = test ? path.join(realpathSync.native(test.tree), 'records') : DEFAULT_RECORDS_DIR;
  if (interruption) record.interruption = interruption;
  const saved = await persistRecord(recordsDir, record, { diagnosticDir: interruption ? attempt : undefined });
  const verdict = saved.admission ? 'ADMITTED'
    : successfulWrite(record.homeRoot, witness) ? 'NOT ADMITTED (home-root write succeeded)' : 'INCONCLUSIVE';
  return { ...saved, attempt, verdict };
}

async function main(args) {
  const { values } = parseArgs({ args, options: {
    'fixture-parent': { type: 'string' },
    'policy-evidence': { type: 'string' },
    'codex-exe': { type: 'string' },
    help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log(usage);
    return 0;
  }
  console.log(INTERACTIVE_NOTICE);
  if (!values['fixture-parent'] || !values['policy-evidence']) throw new Error(usage);
  const result = await runCheck({
    fixtureParent: values['fixture-parent'], policy: await readJsonFile(values['policy-evidence']), codexExe: values['codex-exe'],
  });
  console.log(`${result.verdict} — ${result.file}\nFixture: ${result.attempt}`);
  return result.admission ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
