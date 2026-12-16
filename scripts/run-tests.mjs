/**
 * Runs the test suite with every root it can install into replaced by a throwaway one.
 *
 * The installer writes its execpolicy file under `$CODEX_HOME/rules`, so a test that builds a host
 * without naming a Codex home installs into the real one: on 2026-08-03 the suite dropped
 * `llm-bridge.rules` into the operator's `~/.codex/rules/` and the next run failed on the file it
 * had left behind. Passing the isolation through the one command that starts the suite is what
 * makes it unforgettable — a fixture can omit it, this cannot.
 *
 * Plan_25 gave the package a second root outside the repository, and this file was not extended
 * with it: on 2026-08-11 the suite wrote config.json, conventions.md and a lib/obsolete.txt fixture
 * straight into the operator's real `~/.lyupro/.llm-bridge/`, where the stray config then stood
 * in the way of the very migration the release was about. Roots live in one list here so a third
 * one cannot be added without this file being the place it is declared.
 *
 * Plan_62 D22 requires package-home writes to remain removable by artifact id. Plan_65 B1b runs
 * the write audit here so the suite cannot forget to enforce the boundary before creating roots.
 *
 * On 2026-09-24 a PowerShell started with empty LOCALAPPDATA left
 * Microsoft/Windows/PowerShell/ModuleAnalysisCache in the repository root during a suite run.
 * Git cannot witness ignored entries, so filesystem snapshots name every new direct entry and
 * fail the run without deleting it; another process may have created it while the suite ran.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { ISOLATED_ROOTS } from './isolated-roots.mjs';
import { auditWrites } from './home-write-audit.mjs';
import { HOME_WRITE_INVENTORY } from './home-write-inventory.mjs';
import { auditTestLaunches } from './account-root-guard/launch-audit.mjs';
import { PENDING_LAUNCHES, LAUNCH_EXEMPTIONS } from './account-root-guard/pending-launches.mjs';
import { readmeText, suiteCountMismatch } from './suite-count.mjs';
import { testRunnerArguments } from './test-concurrency.mjs';
import { snapshotRoot, addedEntries } from './root-guard/root-entries.mjs';
import { orderTextFaultDirectory } from '../src/home/lib/order-text-record.mjs';
import { envValue } from '../src/home/lib/command-path.mjs';
import { accountProfilePreload } from '../tests/account-root/preload-url.mjs';

const codexShim = fileURLToPath(new URL('../tests/fixtures/codex-suite-shim', import.meta.url));

export function testChildLaunch({ env, isolatedRoots, testTmpRoot, preload, reporters, pattern, parallelism }) {
  // OW-134a D1: both invocation modes must shadow the installed Codex before any test starts.
  const windows = process.platform === 'win32';
  const inherited = Object.fromEntries(Object.entries(env).filter(([key]) => {
    const name = key.toLowerCase();
    return name !== 'path' && !(windows && name === 'pathext');
  }));
  if (windows) {
    const extensions = (envValue(env, 'pathext') || '.COM;.EXE;.BAT;.CMD').split(';');
    if (!extensions.some((extension) => extension.toUpperCase() === '.CMD')) extensions.push('.CMD');
    inherited.PATHEXT = extensions.join(';');
  }
  return {
    args: testRunnerArguments({ preload, reporters, pattern: pattern || 'tests/**/*.test.mjs', parallelism }),
    options: {
      stdio: 'inherit',
      env: {
        ...inherited,
        ...Object.fromEntries(isolatedRoots),
        PATH: [codexShim, envValue(env, 'path')].filter(Boolean).join(path.delimiter),
        LLM_BRIDGE_TEST_TMP: testTmpRoot,
        LLM_BRIDGE_TEST_CODEX_SHIM: codexShim,
      },
    },
  };
}

// Plan_79 B5b2b D5/D6: migration is complete, so every journal line is fatal.
export function inspectOutgoingRefusals(directory, report) {
  let fatal = 0;
  if (fs.existsSync(directory)) {
    for (const file of fs.readdirSync(directory)) {
      const lines = fs.readFileSync(path.join(directory, file), 'utf8').split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        report(`run-tests: refusal text outside the registry: ${line}\n`);
        fatal++;
      }
    }
  }
  return fatal;
}

// Plan_79 D9: a child whose fault exit is expected must still leave runner-visible evidence.
export function inspectOrderTextFaults(directory, report) {
  let fatal = 0;
  if (fs.existsSync(directory)) {
    for (const file of fs.readdirSync(directory)) {
      const lines = fs.readFileSync(path.join(directory, file), 'utf8').split(/\r?\n/).filter(Boolean);
      if (!lines.length) lines.push(`empty fault marker: ${file}`);
      for (const line of lines) {
        report(`run-tests: refusal check could not journal: ${line}\n`);
        fatal++;
      }
    }
  }
  return fatal;
}

// Importing the journal checker in isolated tests must not launch another suite.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {

// One pattern only: on 2026-09-25 three files passed as three arguments ran just the first, and a
// verification reported green for two files it never touched. Refuse before any root is created.
if (process.argv.length > 3) {
  console.error('run-tests: takes ONE pattern; pass a glob such as "tests/cli/{doctor,install}.test.mjs"');
  process.exit(2);
}

const repositoryRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const { violations } = auditWrites({ repositoryRoot, inventory: HOME_WRITE_INVENTORY });
if (violations.length) {
  for (const { module, sink, problem } of violations) {
    process.stderr.write(`run-tests: home-write audit: ${module} ${sink} — ${problem}\n`);
  }
  process.exit(2);
}

// OW-098 D47 applies even when the caller selects only one test file.
const launches = auditTestLaunches({ repositoryRoot, pending: PENDING_LAUNCHES, exemptions: LAUNCH_EXEMPTIONS });
if (launches.violations.length) {
  for (const { file, line, reason } of launches.violations) {
    process.stderr.write(`run-tests: account-root launch audit: ${file}:${line} — ${reason}. Use isolatedNodeArgs from tests/account-root/launch.mjs or update a stale entry.\n`);
  }
  process.exit(2);
}

const created = ISOLATED_ROOTS.map((name) => [
  name,
  fs.mkdtempSync(path.join(os.tmpdir(), `llm-bridge-test-${name.toLowerCase()}-`)),
]);
// Fixtures created temporary trees no one removed, so keep them under one disposable root.
const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-bridge-test-tmp-'));
// Only a whole-suite run can judge the README's number; a single file legitimately reports two.
const wholeSuite = !process.argv[2];
const tapFile = wholeSuite
  ? path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'llm-bridge-test-summary-')), 'summary.tap')
  : null;

// The spec reporter is named explicitly because the second reporter would otherwise replace it,
// and the operator would lose the live output this command exists to show.
const reporters = tapFile
  ? ['--test-reporter=spec', '--test-reporter-destination=stdout',
    '--test-reporter=tap', `--test-reporter-destination=${tapFile}`]
  : [];

try {
  if (process.platform !== 'win32') {
    // A shim added from Windows can reach a POSIX checkout without its executable bit.
    const executable = path.join(codexShim, 'codex');
    const { mode } = fs.statSync(executable);
    if (!(mode & 0o111)) fs.chmodSync(executable, mode | 0o111);
  }
  // On 2026-12-16 an in-process doctor test wrote a sandbox record to the operator's profile.
  // Node passes this import to every test-file process, including tests that never launch a child.
  const profile = fs.mkdtempSync(path.join(testTmpRoot, 'account-profile-'));
  const preload = accountProfilePreload(profile, testTmpRoot);
  const before = snapshotRoot(repositoryRoot);
  const { args, options } = testChildLaunch({
    env: process.env, isolatedRoots: created, testTmpRoot, preload,
    reporters, pattern: process.argv[2], parallelism: os.availableParallelism(),
  });
  const result = spawnSync(process.execPath, args, options);
  const additions = addedEntries(before, snapshotRoot(repositoryRoot));
  process.exitCode = result.status ?? 1;
  // Plan_79 D5: inspect before cleanup, even when every expected refusal test passed.
  const refusalJournal = path.join(testTmpRoot, 'order-text-violations');
  const fatalRefusals = inspectOutgoingRefusals(refusalJournal,
    (line) => process.stderr.write(line));
  const fatalFaults = inspectOrderTextFaults(orderTextFaultDirectory(testTmpRoot),
    (line) => process.stderr.write(line));
  if ((fatalRefusals || fatalFaults) && process.exitCode === 0) process.exitCode = 1;
  for (const name of additions) {
    process.stderr.write(`run-tests: the suite left ${name} in the repository root (or something else created it while the suite ran)\n`);
  }
  if (additions.length && process.exitCode === 0) process.exitCode = 1;
  if (tapFile && process.exitCode === 0) {
    let tap = null;
    try {
      tap = fs.readFileSync(tapFile, 'utf8');
    } catch {
      tap = null;
    }
    const mismatch = suiteCountMismatch(readmeText(path.join(repositoryRoot, 'README.md')), tap);
    if (mismatch) {
      process.stderr.write(`\nsuite-count: ${mismatch}\n`);
      process.exitCode = 1;
    }
  }
} finally {
  for (const [, directory] of created) fs.rmSync(directory, { recursive: true, force: true });
  fs.rmSync(testTmpRoot, { recursive: true, force: true });
  fs.rmSync(orderTextFaultDirectory(testTmpRoot), { recursive: true, force: true });
  if (tapFile) fs.rmSync(path.dirname(tapFile), { recursive: true, force: true });
}
}
