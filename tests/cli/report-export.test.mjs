import { createHook } from 'node:async_hooks';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { reportExport } from '../../cli/report-export.mjs';
import { resolveProjectRunsDir } from '../../src/home/lib/runner/project-dir.mjs';
import { isolatedNodeArgs, makeAccountProfile } from '../account-root/launch.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const cli = fileURLToPath(new URL('../../bin/llm-bridge.mjs', import.meta.url));
const exec = promisify(execFile);
const reportBytes = Buffer.from('\uFEFF# Arbitration\r\nRésumé.\r\n', 'utf8');
const runName = '2026-11-19_150000_report-export';

function fixture(t, {
  agent = 'codex-arbiter', phase = 'default', verdict = 'OK', report = reportBytes, runsInRepo = false,
  sha256 = createHash('sha256').update(report ?? reportBytes).digest('hex'), unavailable,
} = {}) {
  const root = makeTempTree('report-export-');
  t.after(() => removeTempTree(root));
  const repo = path.join(root, 'project');
  const runsRoot = path.join(runsInRepo ? repo : root, 'runs');
  fs.mkdirSync(repo);
  const { dir: projectRuns } = resolveProjectRunsDir(runsRoot, repo);
  const run = path.join(projectRuns, runName);
  fs.mkdirSync(run);
  fs.writeFileSync(path.join(run, 'meta.json'), JSON.stringify({
    agent, phase, status: verdict,
    report_sha256: sha256 ?? undefined,
    report_unavailable: unavailable,
  }), 'utf8');
  fs.writeFileSync(path.join(run, 'status.json'), JSON.stringify({ agent, repo, state: 'finished' }), 'utf8');
  fs.writeFileSync(path.join(run, 'events.jsonl'), '{}\n', 'utf8');
  if (report !== null) fs.writeFileSync(path.join(run, 'report.md'), report);
  const exportTo = (destination) => reportExport({ run: runName, cwd: repo, runsRootPath: runsRoot, destination });
  const runCommand = (destination) => exec(process.execPath,
    isolatedNodeArgs(makeAccountProfile(), [cli, 'report', 'export', run, destination]),
    { cwd: root, encoding: 'utf8' });
  return { exportTo, runCommand, root, repo, run };
}

function refusal(result, reason) {
  assert.equal(result.exitCode, 1, result.output);
  assert.match(result.output, reason);
  assert.doesNotMatch(result.output, /[\r\n\u2028\u2029]/);
}

test('CLI exports exact bytes relative to the recorded repo when invoked from elsewhere', async (t) => {
  const { runCommand, root, repo, run } = fixture(t);
  const previousRunEntries = fs.readdirSync(run);
  const result = await runCommand('decision.md');
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trimEnd(), `Exported report.md from "${runName}" to "decision.md".`);
  assert.deepEqual(fs.readFileSync(path.join(repo, 'decision.md')), reportBytes);
  assert.deepEqual(fs.readFileSync(path.join(run, 'report.md')), reportBytes);
  assert.deepEqual(fs.readdirSync(run), previousRunEntries);
  assert.ok(!fs.existsSync(path.join(root, 'decision.md')));
});

for (const [agent, phase] of [
  ['codex-arbiter', 'default'],
  ['codex-scout', 'default'],
  ['codex-advisor', 'advise'],
  ['codex-review', 'default'],
]) {
  test(`exports the attested bytes from ${agent} (${phase})`, async (t) => {
    const { exportTo, repo } = fixture(t, { agent, phase });
    const result = await exportTo('plans/decision.md');
    assert.equal(result.exitCode, 0, result.output);
    assert.deepEqual(fs.readdirSync(path.join(repo, 'plans')), ['decision.md']);
    assert.deepEqual(fs.readFileSync(path.join(repo, 'plans', 'decision.md')), reportBytes);
  });
}

test('a second export finds identical bytes and preserves the existing file', async (t) => {
  const { exportTo, repo } = fixture(t);
  const destination = path.join(repo, 'decision.md');
  assert.equal((await exportTo(destination)).exitCode, 0);
  fs.utimesSync(destination, 1_700_000_000, 1_700_000_000);
  const before = fs.statSync(destination);
  const result = await exportTo('decision.md');
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.output, `Already exported report.md from "${runName}" to "decision.md".`);
  assert.deepEqual(fs.readFileSync(destination), reportBytes);
  assert.equal(fs.statSync(destination).mtimeMs, before.mtimeMs);
});

test('a different existing destination is refused and left byte-identical', async (t) => {
  const { exportTo, repo } = fixture(t);
  const destination = path.join(repo, 'decision.md');
  const existing = Buffer.from([0x00, 0x7F, 0xFF]);
  fs.writeFileSync(destination, existing);
  refusal(await exportTo('decision.md'), /already exists with different bytes/);
  assert.deepEqual(fs.readFileSync(destination), existing);
});

test('concurrent CLI exports both succeed and leave one copy', async (t) => {
  const report = Buffer.alloc(8 * 1024 * 1024, 0x61);
  const { runCommand, repo } = fixture(t, { report });
  const results = await Promise.all([runCommand('plans/decision.md'), runCommand('plans/decision.md')]);
  assert.deepEqual(results.map(({ stdout }) => stdout.split(' report.md')[0]).sort(), ['Already exported', 'Exported']);
  assert.ok(results.every(({ stderr }) => stderr === ''));
  assert.deepEqual(fs.readdirSync(path.join(repo, 'plans')), ['decision.md']);
  assert.deepEqual(fs.readFileSync(path.join(repo, 'plans', 'decision.md')), report);
});

test('a publication collision with a partial copy is refused immediately without a timer', async (t) => {
  const { exportTo, repo } = fixture(t);
  const destination = path.join(repo, 'decision.md');
  const partial = reportBytes.subarray(0, 5);
  const link = fs.linkSync;
  const publish = t.mock.method(fs, 'linkSync', (temporary, file) => {
    assert.equal(file, path.join(fs.realpathSync.native(repo), 'decision.md'));
    fs.writeFileSync(file, partial, { flag: 'wx' });
    return link(temporary, file);
  });
  // OW-142 D2 forbids waiting for a partial copy, regardless of how quickly a timer would fire.
  let timeouts = 0;
  const timers = createHook({ init(_id, type) { if (type === 'Timeout') timeouts += 1; } }).enable();
  try {
    refusal(await exportTo('decision.md'), /already exists with different bytes/);
    assert.equal(timeouts, 0);
  } finally {
    timers.disable();
  }
  assert.equal(publish.mock.callCount(), 1);
  assert.deepEqual(fs.readFileSync(destination), partial);
  assert.deepEqual(fs.readdirSync(repo), ['decision.md']);
  refusal(await exportTo('decision.md'), /already exists with different bytes/);
  assert.equal(publish.mock.callCount(), 1);
  assert.deepEqual(fs.readFileSync(destination), partial);
  assert.deepEqual(fs.readdirSync(repo), ['decision.md']);
});

test('a volume without hard links leaves neither the report nor its temporary', async (t) => {
  const { exportTo, repo } = fixture(t);
  const link = t.mock.method(fs, 'linkSync', (temporary, file) => {
    assert.equal(path.dirname(temporary), path.dirname(file));
    assert.deepEqual(fs.readFileSync(temporary), reportBytes);
    assert.ok(!fs.existsSync(file));
    throw Object.assign(new Error('Hard links unavailable'), { code: 'ENOTSUP' });
  });

  refusal(await exportTo('plans/decision.md'), /non-replacing hard link on the destination volume \(ENOTSUP\)/);
  assert.equal(link.mock.callCount(), 1);
  assert.deepEqual(fs.readdirSync(path.join(repo, 'plans')), []);
});

test('export publishes the verified buffer even when the source changes after verification', async (t) => {
  const { exportTo, repo, run } = fixture(t, { agent: 'codex-review' });
  const source = path.join(run, 'report.md');
  const edited = Buffer.from('Changed after verification.\n', 'utf8');
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', (file, ...options) => {
    if (file === source) reads += 1;
    return read(file, ...options);
  });
  const mkdir = fs.mkdirSync;
  const parent = path.join(fs.realpathSync.native(repo), 'plans');
  t.mock.method(fs, 'mkdirSync', (file, ...options) => {
    if (file === parent) fs.writeFileSync(source, edited);
    return mkdir(file, ...options);
  });

  const result = await exportTo('plans/decision.md');
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(reads, 1);
  assert.deepEqual(read(source), edited);
  assert.deepEqual(read(path.join(parent, 'decision.md')), reportBytes);
});

for (const [label, options, reason] of [
  ['a codex-build run', { agent: 'codex-build' }, /codex-build.*has no attested report/],
  ['an advisor scope pass', { agent: 'codex-advisor', phase: 'scope' }, /codex-advisor scope pass/],
  ['a non-OK verdict', { verdict: 'FAIL' }, /OK verdict in meta\.json.*FAIL/],
  ['a missing report', { report: null }, /report\.md is missing/],
  ['an OK verdict without a report hash', { sha256: null }, /predates report attestation.*no report_sha256/],
  ['an invalid report hash', { sha256: `${'a'.repeat(63)}\n` }, /invalid report_sha256/],
  ['an unavailable report', {
    agent: 'codex-scout', sha256: null, report: null,
    unavailable: { stage: 'write', reason: 'Write failed.\r\nDisk full.\u2028No space recovered.\u2029Try later.' },
  }, /write.*Write failed\. Disk full\. No space recovered\. Try later\./],
]) {
  test(`export refuses ${label}`, async (t) => {
    const { exportTo, repo } = fixture(t, options);
    refusal(await exportTo('plans/decision.md'), reason);
    assert.deepEqual(fs.readdirSync(repo), []);
  });
}

test('export refuses edited report bytes even if the source is restored after reading', async (t) => {
  const { exportTo, repo, run } = fixture(t);
  const source = path.join(run, 'report.md');
  fs.appendFileSync(source, 'Edited.\n', 'utf8');
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...options) => {
    const bytes = read(file, ...options);
    if (file === source) fs.writeFileSync(source, reportBytes);
    return bytes;
  });

  refusal(await exportTo('plans/decision.md'), /report\.md no longer matches meta\.json#report_sha256/);
  assert.deepEqual(read(source), reportBytes);
  assert.deepEqual(fs.readdirSync(repo), []);
});

test('lack of an attested report points to reconstruction only for supported roles', async (t) => {
  for (const [agent, phase] of [['codex-scout', 'default'], ['codex-review', 'default'], ['codex-advisor', 'advise']]) {
    for (const unavailable of [undefined, { stage: 'write', reason: 'Write failed.' }]) {
      const { exportTo, repo } = fixture(t, { agent, phase, unavailable, sha256: null, report: null });
      refusal(await exportTo('plans/decision.md'), /report reconstruct <absolute run folder> <path>/);
      assert.deepEqual(fs.readdirSync(repo), []);
    }
  }
  const { exportTo } = fixture(t, { agent: 'codex-arbiter', sha256: null, report: null });
  assert.doesNotMatch((await exportTo('decision.md')).output, /report reconstruct/);
});

test('export refuses a report path that is a directory', async (t) => {
  const { exportTo, run, repo } = fixture(t, { report: null });
  fs.mkdirSync(path.join(run, 'report.md'));
  refusal(await exportTo('plans/decision.md'), /report\.md as a regular file/);
  assert.deepEqual(fs.readdirSync(repo), []);
});

test('export refuses destinations outside the recorded repo, including a sibling with its prefix', async (t) => {
  const { exportTo, root } = fixture(t);
  for (const target of ['../project-other/decision.md', path.join(root, 'project-other', 'decision.md')]) {
    refusal(await exportTo(target), /outside the recorded repository/);
  }
  assert.ok(!fs.existsSync(path.join(root, 'project-other')));
});

test('export refuses to follow a linked parent outside the repository', async (t) => {
  const { exportTo, root, repo } = fixture(t);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(repo, 'plans'), process.platform === 'win32' ? 'junction' : 'dir');
  refusal(await exportTo('plans/missing/decision.md'), /outside the recorded repository/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('export refuses a destination link outside the repository', async (t) => {
  const { exportTo, root, repo } = fixture(t);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(repo, 'decision.md'), process.platform === 'win32' ? 'junction' : 'dir');
  refusal(await exportTo('decision.md'), /outside the recorded repository/);
  assert.ok(fs.lstatSync(path.join(repo, 'decision.md')).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('export checks a destination link that appears during publication before reading it', async (t) => {
  const { exportTo, root, repo } = fixture(t);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  const link = fs.linkSync;
  const publish = t.mock.method(fs, 'linkSync', (temporary, file) => {
    fs.symlinkSync(outside, file, process.platform === 'win32' ? 'junction' : 'dir');
    return link(temporary, file);
  });

  refusal(await exportTo('decision.md'), /outside the recorded repository/);
  assert.equal(publish.mock.callCount(), 1);
  assert.ok(fs.lstatSync(path.join(repo, 'decision.md')).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(repo), ['decision.md']);
  assert.deepEqual(fs.readdirSync(outside), []);
});

for (const [label, inside, reason] of [
  ['outside the repository', false, /outside the recorded repository/],
  ['to another folder of the repository', true, /parent changed during export/],
]) {
  test(`export rechecks a physical parent that moved ${label} before linking`, async (t) => {
    const { exportTo, root, repo } = fixture(t);
    const parent = path.join(fs.realpathSync.native(repo), 'plans');
    const moved = path.join(inside ? fs.realpathSync.native(repo) : root, 'moved');
    fs.mkdirSync(parent);
    fs.mkdirSync(moved);
    const fsync = fs.fsyncSync;
    let flushed = false;
    t.mock.method(fs, 'fsyncSync', (fd) => {
      fsync(fd);
      flushed = true;
    });
    const realpath = fs.realpathSync.native;
    t.mock.method(fs.realpathSync, 'native', (file, ...options) => {
      return flushed && file === parent ? moved : realpath(file, ...options);
    });
    const publish = t.mock.method(fs, 'linkSync');

    refusal(await exportTo('plans/decision.md'), reason);
    assert.equal(flushed, true);
    assert.equal(publish.mock.callCount(), 0);
    assert.deepEqual(fs.readdirSync(parent), []);
    assert.deepEqual(fs.readdirSync(moved), []);
  });
}

test('export allows linked parents inside the repository', async (t) => {
  const { exportTo, repo } = fixture(t);
  const plans = path.join(repo, 'plans');
  fs.mkdirSync(plans);
  fs.symlinkSync(plans, path.join(repo, 'plan-link'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = await exportTo('plan-link/decision.md');
  assert.equal(result.exitCode, 0, result.output);
  assert.match(result.output, /"plan-link\/decision\.md"/);
  assert.deepEqual(fs.readFileSync(path.join(plans, 'decision.md')), reportBytes);
});

test('export refuses to write into a run folder inside the repository', async (t) => {
  const { exportTo, repo, run } = fixture(t, { runsInRepo: true });
  fs.symlinkSync(run, path.join(repo, 'run-link'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const target of [path.join(run, 'missing', 'decision.md'), 'run-link/missing/decision.md']) {
    refusal(await exportTo(target), /inside the run folder/);
  }
  assert.ok(!fs.existsSync(path.join(run, 'missing')));
});

test('export refuses non-Markdown paths and directory destinations', async (t) => {
  const { exportTo, repo } = fixture(t);
  fs.mkdirSync(path.join(repo, 'directory.md'));
  refusal(await exportTo('missing/decision.txt'), /ending in \.md/);
  if (process.platform === 'win32') {
    refusal(await exportTo('missing/decision.md:stream.md'), /ending in \.md/);
  }
  refusal(await exportTo('directory.md'), /Destination is a directory/);
  assert.deepEqual(fs.readdirSync(repo), ['directory.md']);
});

test('export requires an absolute repository root from the run record', async (t) => {
  const { exportTo, run, repo } = fixture(t);
  const status = path.join(run, 'status.json');
  for (const record of [{}, { repo: '.' }]) {
    fs.writeFileSync(status, JSON.stringify(record), 'utf8');
    refusal(await exportTo('plans/decision.md'), /absolute repository root in status\.json/);
  }
  assert.deepEqual(fs.readdirSync(repo), []);
});

test('export creates nested parents even after events.jsonl was pruned', async (t) => {
  const { exportTo, repo, run } = fixture(t);
  fs.unlinkSync(path.join(run, 'events.jsonl'));
  const destination = path.join('docs', 'plans', 'decision.md');
  const result = await exportTo(destination);
  assert.equal(result.exitCode, 0, result.output);
  assert.deepEqual(fs.readFileSync(path.join(repo, destination)), reportBytes);
  assert.ok(!fs.existsSync(path.join(run, 'events.jsonl')));
});
