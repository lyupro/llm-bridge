import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { main } from '../../bin/llm-bridge.mjs';
import { reportReconstruct } from '../../cli/report-reconstruct.mjs';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import { validAdvice } from '../meta/advisor-fixtures.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const cli = fileURLToPath(new URL('../../bin/llm-bridge.mjs', import.meta.url));
const exec = promisify(execFile);
const runName = '2026-12-18_140000_reconstruct';
const scout = 'codex-scout';
const advisor = 'codex-advisor';
const review = 'codex-review';
const reports = {
  [scout]: { report_markdown: '# Scout notes\r\n\r\nRésumé.\r\n' },
  [advisor]: validAdvice(),
  [review]: { verdict: 'approve', summary: 'Complete review.', findings: [], next_steps: [] },
};

function fixture(t, { agent = scout, meta = {}, status = {}, result = reports[agent], withDigest = false } = {}) {
  const root = makeTempTree('report-reconstruct-');
  t.after(() => removeTempTree(root));
  const repo = path.join(root, 'project');
  const run = path.join(repo, runName);
  fs.mkdirSync(run, { recursive: true });
  const phase = agent === advisor ? 'advise' : 'default';
  const name = agent === review ? 'review.json' : 'result.json';
  const answer = path.join(run, name);
  const bytes = Buffer.from(`\uFEFF${JSON.stringify(result)} \r\n`, 'utf8');
  const digest = createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(answer, bytes);
  const record = (file, value) => fs.writeFileSync(path.join(run, file), JSON.stringify(value), 'utf8');
  record('meta.json', { agent, phase, status: 'OK', ...(withDigest ? { answer_sha256: digest } : {}), ...meta });
  record('status.json', { repo, agent, phase, state: 'finished', status: 'OK', ...status });
  const reconstruct = (destination, from = run) => reportReconstruct({ run: from, destination });
  const runCommand = (from, destination) => exec(process.execPath,
    isolatedNodeArgs(makeAccountProfile(), [cli, 'report', 'reconstruct', from, destination]),
    { cwd: root, encoding: 'utf8' });
  return { root, repo, run, name, answer, bytes, digest, reconstruct, runCommand };
}

function refusal(result, reason) {
  assert.equal(result.exitCode, 1, result.output);
  assert.match(result.output, reason);
  assert.doesNotMatch(result.output, /[\r\n\u2028\u2029]/);
}

function runFiles(run) {
  return fs.readdirSync(run).map((name) => [name, fs.readFileSync(path.join(run, name))]);
}

test('report family and action help advertise the appropriate run arguments', async () => {
  const output = [];
  const io = { log: (line) => output.push(line), error: (line) => output.push(line) };
  assert.equal(await main(['report', '-h'], io), 0);
  assert.match(output.pop(), /llm-bridge report export <run> <path>[\s\S]*llm-bridge report reconstruct <absolute run folder> <path>/);
  assert.equal(await main(['report', 'reconstruct', '-h'], io), 0);
  const help = output.pop();
  assert.match(help, /llm-bridge report reconstruct <absolute run folder> <path>/);
  assert.doesNotMatch(help, /report export/);
  assert.equal(await main(['report', 'reconstruct'], io), 2);
  assert.equal(output.pop(), 'Usage: llm-bridge report reconstruct <absolute run folder> <path>');
});

test('CLI reconstructs after transport pruning and preserves the whole run folder', async (t) => {
  const f = fixture(t, { withDigest: true, meta: { report_unavailable: { stage: 'write', reason: 'Volume full.' } } });
  assert.equal(fs.existsSync(path.join(f.run, 'events.jsonl')), false);
  const before = runFiles(f.run);
  const destination = 'plans/decision.md';
  const result = await f.runCommand(f.run, destination);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trimEnd(), `Reconstructed report.md from "${runName}" to "${destination}" (unattested).`);
  const report = fs.readFileSync(path.join(f.repo, destination), 'utf8');
  assert.ok(report.endsWith(reports[scout].report_markdown + '\n'));
  assert.ok(report.includes('The source matches the digest recorded with the verdict.'));
  assert.deepEqual(runFiles(f.run), before);
  assert.equal(fs.existsSync(path.join(f.root, destination)), false);
});

for (const [agent, heading] of [[advisor, 'Advisor'], [review, 'Review']]) {
  test(`reconstructs the saved ${heading.toLowerCase()} answer`, (t) => {
    const f = fixture(t, { agent });
    assert.equal(f.reconstruct('decision.md').exitCode, 0);
    const report = fs.readFileSync(path.join(f.repo, 'decision.md'), 'utf8');
    assert.match(report, new RegExp(`^# ${heading} report$`, 'm'));
    assert.ok(report.includes(`Source \`${f.name}\` · SHA-256 \`${f.digest}\``));
  });
}

test('older status records can omit role, phase and outcome', (t) => {
  const f = fixture(t, { agent: advisor, status: { agent: undefined, phase: undefined, status: undefined } });
  assert.equal(f.reconstruct('decision.md').exitCode, 0);
});

test('reconstructs an old advisor answer without inventing a recorded decision', (t) => {
  const { already_decided, ...result } = validAdvice();
  const f = fixture(t, { agent: advisor, result });
  assert.equal(f.reconstruct('decision.md').exitCode, 0);
  const report = fs.readFileSync(path.join(f.repo, 'decision.md'), 'utf8');
  assert.ok(report.endsWith('## Already decided\n\nNot recorded in this answer.\n'));
});

for (const [label, options, pattern] of [
  ['non-OK meta', { meta: { status: 'FAIL' } }, /OK verdict in meta\.json/],
  ['scope phase', { agent: advisor, meta: { phase: 'scope' } }, /role and phase/],
  ['missing advisor phase', { agent: advisor, meta: { phase: undefined } }, /recorded phase/],
  ['build role', { agent: 'codex-build' }, /role and phase/],
  ['arbiter role', { agent: 'codex-arbiter' }, /role and phase/],
  ['contradictory status role', { status: { agent: review } }, /status\.json#agent contradicts/],
  ['contradictory status phase', { status: { phase: 'scope' } }, /status\.json#phase contradicts/],
  ['contradictory status outcome', { status: { status: 'FAIL' } }, /status\.json#status contradicts/],
  ['running status', { status: { state: 'running' } }, /still records the run as running/],
  ['missing repo', { status: { repo: undefined } }, /absolute repository root/],
  ['relative repo', { status: { repo: '.' } }, /absolute repository root/],
  ['invalid answer hash', { meta: { answer_sha256: 'bad' } }, /invalid answer_sha256/],
  ['null answer hash', { meta: { answer_sha256: null } }, /invalid answer_sha256/],
  ['recorded report hash without report.md', { meta: { report_sha256: 'a'.repeat(64) } }, /report export/],
  ['malformed report hash', { meta: { report_sha256: null } }, /report export/],
  ['unknown scout shape', { result: {} }, /report_markdown/],
  ['unknown advisor shape', { agent: advisor, result: { ...validAdvice(), why: null } }, /report list/],
  ['malformed advisor decision', { agent: advisor, result: { ...validAdvice(), already_decided: null } }, /malformed already_decided/],
  ['unknown review shape', { agent: review, result: { ...reports[review], findings: 'none' } }, /findings/],
]) {
  test(`refuses ${label} before creating any destination`, (t) => {
    const f = fixture(t, options);
    refusal(f.reconstruct('plans/decision.md'), pattern);
    assert.deepEqual(fs.readdirSync(f.repo), [runName]);
  });
}

test('refuses relative run paths, changed bytes, and missing answers before creating any destination', (t) => {
  const f = fixture(t, { withDigest: true });
  const relativePaths = [runName, `runs/${runName}`];
  if (process.platform === 'win32') relativePaths.push(`\\${path.relative(path.parse(f.run).root, f.run)}`);
  for (const run of relativePaths) {
    refusal(f.reconstruct('plans/decision.md', run), /full path to the run folder/);
  }
  fs.appendFileSync(f.answer, ' ', 'utf8');
  refusal(f.reconstruct('plans/decision.md'), /no longer matches meta\.json#answer_sha256/);
  fs.renameSync(f.answer, path.join(f.run, 'renamed.json'));
  refusal(f.reconstruct('plans/decision.md'), /result\.json is missing/);
  assert.deepEqual(fs.readdirSync(f.repo), [runName]);
});

test('a repository path that depends on the current Windows drive is refused', (t) => {
  const f = fixture(t, { status: { repo: '\\project' } });
  refusal(f.reconstruct('plans/decision.md'), /absolute repository root/);
  assert.deepEqual(fs.readdirSync(f.repo), [runName]);
});

test('refuses a recorded repository path that does not exist', (t) => {
  const missing = path.join(makeTempTree('reconstruct-missing-repo-'), 'missing');
  t.after(() => removeTempTree(path.dirname(missing)));
  const f = fixture(t, { status: { repo: missing } });
  refusal(f.reconstruct('plans/decision.md'), /ENOENT/);
  assert.equal(fs.existsSync(missing), false);
});

test('uses the single read of the answer even if it changes before rendering', (t) => {
  const f = fixture(t, { withDigest: true });
  const read = fs.readFileSync;
  let answerReads = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const bytes = read(file, ...args);
    if (file === f.answer) {
      answerReads += 1;
      fs.writeFileSync(file, '{"report_markdown":"Edited."}', 'utf8');
    }
    return bytes;
  });
  assert.equal(f.reconstruct('decision.md').exitCode, 0);
  assert.equal(answerReads, 1);
  const report = read(path.join(f.repo, 'decision.md'), 'utf8');
  assert.ok(report.endsWith(reports[scout].report_markdown + '\n'));
});

test('reconstruction has no process or timer and reads only its three run records', (t) => {
  const f = fixture(t);
  const seen = [];
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    seen.push(file);
    return read(file, ...args);
  });
  const types = [];
  const hook = createHook({ init(_id, type) { types.push(type); } }).enable();
  try {
    refusal(f.reconstruct('decision.md', runName), /full path/);
    assert.equal(f.reconstruct('decision.md').exitCode, 0);
  } finally {
    hook.disable();
  }
  assert.deepEqual(seen, ['meta.json', 'status.json', 'result.json'].map((name) => path.join(f.run, name)));
  assert.doesNotMatch(types.join(' '), /Timeout|PROCESSWRAP/);
});

test('an identical destination stays untouched and different bytes are refused', (t) => {
  const f = fixture(t);
  const file = path.join(f.repo, 'decision.md');
  assert.equal(f.reconstruct('decision.md').exitCode, 0);
  fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
  const before = fs.statSync(file);
  const result = f.reconstruct(file);
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, `Already reconstructed report.md from "${runName}" to "decision.md" (unattested).`);
  assert.equal(fs.statSync(file).mtimeMs, before.mtimeMs);
  const different = Buffer.from([0x00, 0x7f, 0xff]);
  fs.writeFileSync(file, different);
  refusal(f.reconstruct(file), /already exists with different bytes/);
  assert.deepEqual(fs.readFileSync(file), different);
});

test('reconstruction cannot publish within its run folder or outside the repository', (t) => {
  const f = fixture(t);
  refusal(f.reconstruct(path.join(f.run, 'plans', 'decision.md')), /inside the run folder/);
  refusal(f.reconstruct('../plans/decision.md'), /outside the recorded repository/);
  assert.equal(fs.existsSync(path.join(f.run, 'plans')), false);
  assert.equal(fs.existsSync(path.join(f.root, 'plans')), false);
});
