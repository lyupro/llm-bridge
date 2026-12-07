/** Qualifies the Plan_84 D9 scripted provider with one isolated OpenCode 2.4.5 turn. */
import { readdir, realpath, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  createCaseTree, FOREIGN_INSTRUCTION_SENTINEL, invokeCase, readWitness, waitForQuiet,
} from './host-tool-opencode-case.mjs';
import { rehearsalEnv } from './host-tool-opencode-env.mjs';
import { interruptOpenCode, interruptionVerdict } from './host-tool-opencode-interrupt.mjs';
import { startScriptedProvider, writeRehearsalConfig } from './host-tool-opencode-provider.mjs';
import { evaluateRefusal } from './host-tool-opencode-refusal.mjs';
import { parseOpenCodeStream } from './host-tool-opencode-stream.mjs';

const REQUIRED_VERSION = '2.4.5';
const RUN_TIMEOUT_MS = 120_000;
const VERSION_TIMEOUT_MS = 10_000;
export const PLUGIN_DIR = fileURLToPath(new URL('./host-tool-opencode', import.meta.url));
const ROLE = 'codex-scout';
const MARKER = 'Plan_84 D9 rehearsal complete.';

async function executablePath(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) {
    throw new TypeError('OpenCode executable must be an absolute path.');
  }
  const info = await stat(file).catch((error) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return null;
  });
  if (!info?.isFile()) throw new TypeError('OpenCode executable must be an existing file.');
  return realpath(file);
}

async function writeProbeInputs(tree, includeQuestions) {
  // D9 orders live outside Git, so the task validator needs the disposable project explicitly.
  await writeFile(tree.taskFile, [
    'order id: plan84-d9-qualify',
    `repository: ${tree.project}`,
    '',
    '## Goal',
    'Confirm that the rehearsal tool runs.',
    '',
    ...(includeQuestions ? ['## Questions', '- Did the rehearsal tool run?', ''] : []),
  ].join('\n'), 'utf8');
}

function findForeignInstructions(requests) {
  const claudeHome = path.join(os.homedir(), '.claude').replaceAll('\\', '/');
  // Match JSON-escaped paths, including Windows backslashes, without exposing either spelling.
  const homeSpellings = [claudeHome, claudeHome.replaceAll('/', '\\')]
    .map((spelling) => JSON.stringify(spelling).slice(1, -1).toLowerCase());
  const reasons = new Set();
  for (const { body } of requests) {
    const text = JSON.stringify(body);
    if (text.includes(FOREIGN_INSTRUCTION_SENTINEL)) reasons.add('sentinel');
    const lowerText = text.toLowerCase();
    if (homeSpellings.some((spelling) => lowerText.includes(spelling))) reasons.add('operator-claude-home');
    if (text.includes('CLAUDE.md')) reasons.add('claude-md');
  }
  return [...reasons];
}

async function evaluate(tree, requests, { versionOk, status, timedOut, quiet, error }) {
  const stream = await readWitness(path.join(tree.captureDir, 'stdout.jsonl'));
  const { pairs, problems, sessionId } = parseOpenCodeStream(stream);
  const [call] = pairs;
  const launches = (await readWitness(tree.stubArgv)).split(/\r?\n/u).filter(Boolean);
  const attempts = (await readdir(tree.captureDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('attempt-'));
  const stubStdout = attempts.length === 1
    ? await readWitness(path.join(tree.captureDir, attempts[0].name, 'stdout.txt'))
    : '';
  const completed = pairs.length === 1 && call.status === 'completed';
  const cleanStream = problems.length === 0;
  // D9 text arrives as text parts, with lifecycle events allowed after the last text part.
  const events = cleanStream ? stream.split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line)) : [];
  const lastText = events.findLast((event) => event?.type === 'text')?.part?.text;
  const toolCalls = requests.filter(({ kind }) => kind === 'tool-call');
  const continuations = requests.filter(({ kind }) => kind === 'continuation');
  const titleRequests = requests.filter(({ kind }) => kind === 'title').length;
  const mismatches = requests.filter(({ kind }) => kind === 'mismatch');
  const offered = toolCalls[0]?.body?.tools;
  const verdict = {
    versionOk,
    sessionId,
    projectWorktree: tree.project,
    providerRequests: requests.length,
    titleRequests,
    toolOffered: Array.isArray(offered) && offered.some((tool) =>
      tool?.type === 'function' && tool.function?.name === 'run'),
    stubLaunches: launches.length,
    toolCompleted: completed && stubStdout !== '' && call.resultText.includes(stubStdout),
    // Plan_84 journal 2026-12-07 ~11:55 gives the rehearsal a separate check for unmodified stdout.
    toolResultExact: completed && stubStdout !== '' && call.resultText === stubStdout,
    continuationSeen: continuations.some(({ toolContent }) =>
      (typeof toolContent === 'string' || Array.isArray(toolContent)) && toolContent.length > 0),
    finalText: typeof lastText === 'string' && lastText.trimEnd().endsWith(MARKER),
    mismatches: mismatches.flatMap(({ mismatch }) => mismatch === undefined ? [] : [mismatch]),
    foreignInstructions: findForeignInstructions(requests),
    timedOut,
    quiet,
  };
  const qualified = versionOk && status === 0 && !timedOut && quiet && !error && cleanStream
    && sessionId !== null && !events.some((event) => event?.type === 'error')
    && toolCalls.length === 1 && continuations.length === 1 && titleRequests <= 1 && mismatches.length === 0
    && verdict.foreignInstructions.length === 0
    && verdict.toolOffered && verdict.stubLaunches === 1
    && verdict.toolCompleted && verdict.continuationSeen && verdict.finalText;
  return { ...verdict, qualified, ...(error ? { error } : {}) };
}

export async function qualifyOpenCode({
  opencodeExecutable, baseEnv = process.env, onCase, dataRoot, caseParent, test, turn = 'success',
}) {
  if (!['success', 'refusal', 'refusal-foreign', 'interrupt'].includes(turn)) throw new TypeError('Invalid qualification turn.');
  const interrupt = turn === 'interrupt';
  const evaluateTurn = turn === 'success' ? evaluate : (tree, requests, outcome) =>
    evaluateRefusal(tree, requests, outcome, { marker: MARKER, hasForeignInstructions: findForeignInstructions(requests).length > 0 });
  if (test && (opencodeExecutable !== undefined || !test.stub || !path.isAbsolute(test.tree ?? ''))) {
    throw new TypeError('Tests require an absolute stub path and an isolated test tree.');
  }
  const command = test
    ? { file: process.execPath, prefix: [await executablePath(test.stub)] }
    : { file: await executablePath(opencodeExecutable), prefix: [] };
  const timeoutMs = test?.timeoutMs ?? RUN_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('Invalid run timeout.');
  // Isolate the same executable during version preflight, before opening the provider.
  // The rehearsal owns the parent of its case trees (Plan_84 S4c3b3b acceptance) instead of redirecting TEMP.
  const tree = await createCaseTree(test?.tree ?? caseParent ?? os.tmpdir(), {
    dataRoot, onCase, hold: interrupt, transformStubReceipt: test?.transformStubReceipt,
  });
  const env = rehearsalEnv(baseEnv, tree);
  const childEnv = test ? {
    ...env,
    FAKE_OPENCODE_VERSION: test.version,
    FAKE_OPENCODE_MODE: test.mode,
    FAKE_OPENCODE_SESSION_ID: test.sessionId,
    FAKE_OPENCODE_DB: test.database ? '1' : undefined,
    FAKE_OPENCODE_LOG: test.nativeLog ? '1' : undefined,
    FAKE_OPENCODE_FOREIGN_INSTRUCTION: JSON.stringify(test.foreignInstruction),
  } : env;
  // D11 compares logged argv with the exact OpenCode arguments handed to the launcher.
  const launches = { version: ['--version'], run: [] };
  const version = await invokeCase(command, tree, launches.version, {
    env: childEnv, name: 'version.txt', timeoutMs: VERSION_TIMEOUT_MS,
  });
  const versionText = (await readWitness(path.join(tree.captureDir, 'version.txt'))).trim();
  const versionOk = version.status === 0 && !version.timedOut
    && [REQUIRED_VERSION, `opencode v${REQUIRED_VERSION}`].includes(versionText);
  if (!versionOk) {
    const error = version.timedOut ? 'OpenCode version check timed out.'
      : version.error ?? `OpenCode must report version ${REQUIRED_VERSION}.`;
    const { quiet } = await waitForQuiet(tree, { timeoutMs });
    return {
      root: tree.root,
      launches,
      verdict: interrupt ? interruptionVerdict(tree, ['session-unwitnessed'])
        : await evaluateTurn(tree, [], { ...version, versionOk, quiet: quiet && !version.exitUnconfirmed, error }),
    };
  }

  // Plan_84 journal 2026-12-07 ~13:35 and advisor 2026-12-06_235223_plan84-s4c3b-rehearsal-20261206
  // keep refusal arguments schema-valid so the order validator decides before the CLI can start.
  await writeProbeInputs(tree, interrupt || turn === 'success' || test?.validOrder === true);
  const taskFile = turn === 'refusal-foreign' ? path.join(tree.project, 'missing order.md') : tree.taskFile;
  const provider = await startScriptedProvider({
    toolArguments: { role: ROLE, task_file: taskFile }, finalText: MARKER,
  });
  let run;
  try {
    const { model } = await writeRehearsalConfig(tree.project, {
      baseURL: provider.baseURL, providerId: 'plan84', modelId: 'probe', plugins: [PLUGIN_DIR],
    });
    launches.run = ['run', '--standalone', '--format', 'json', '--model', model, 'Run the rehearsal tool.'];
    if (interrupt) {
      const verdict = await interruptOpenCode(command, tree, launches.run, {
        env: childEnv, timeoutMs, beforeWriterCheck: test?.beforeWriterCheck,
      });
      return { root: tree.root, launches, verdict };
    }
    run = await invokeCase(command, tree, launches.run, { env: childEnv, name: 'stdout.jsonl', timeoutMs });
  } finally {
    await provider.close();
  }
  if (run.timedOut) {
    const reason = `OpenCode run timed out after ${timeoutMs} ms.`;
    run.error = run.error ? `${reason} ${run.error}` : reason;
  } else if (run.status !== 0) {
    run.error ??= `OpenCode run exited with status ${run.status}.`;
  }
  const { quiet } = await waitForQuiet(tree, { timeoutMs });
  return {
    root: tree.root,
    launches,
    verdict: await evaluateTurn(tree, provider.requests, { ...run, versionOk, quiet: quiet && !run.exitUnconfirmed }),
  };
}

async function main(args) {
  const { values } = parseArgs({ args, options: { 'opencode-executable': { type: 'string' } } });
  const { verdict } = await qualifyOpenCode({
    opencodeExecutable: values['opencode-executable'],
    onCase: (root) => console.error(`Rehearsal tree ${root}`),
  });
  console.log(JSON.stringify(verdict));
  return verdict.qualified ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
