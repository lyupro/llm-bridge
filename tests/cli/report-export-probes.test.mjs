/** Verifies paired arbiter export, interruption recovery, and transport cleanup. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { prune } from '../../cli/prune.mjs';
import { reportExport } from '../../cli/report-export.mjs';
import * as judge from '../../src/home/lib/meta/run-rows.mjs';
import * as retention from '../../src/home/lib/retention.mjs';
import { resolveProjectRunsDir } from '../../src/home/lib/runner/project-dir.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const runName = '2026-07-01_090000_arbiter';
const reportName = 'decision.md';
const companionName = 'decision.probes.md';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

function fixture(t) {
  const root = makeTempTree('export-probes-');
  t.after(() => removeTempTree(root));
  const repo = path.join(root, 'project');
  fs.mkdirSync(repo);
  const runsRoot = path.join(root, 'runs');
  const { dir: project, name: projectName } = resolveProjectRunsDir(runsRoot, repo);
  const run = path.join(project, runName);
  fs.mkdirSync(run);
  const write = (name, value) => fs.writeFileSync(path.join(run, name), value, 'utf8');
  const companion = Buffer.from(`# Arbiter probes for \`${runName}\`\n\nRésultat. 😀\n`, 'utf8');
  const sha256 = digest(companion);
  const report = Buffer.from('# Arbiter report\n\n## Probes\n\n' +
    `Raw probes: \`probes.md\` in the run folder, SHA-256 ${sha256}. ` +
    'Export places it beside the report as `<report name>.probes.md`.\n\n- One probe.\n', 'utf8');
  const meta = { agent: 'codex-arbiter', status: 'OK', report_sha256: digest(report), probes_sha256: sha256 };
  const writeMeta = (value) => write('meta.json', JSON.stringify(value));
  writeMeta(meta);
  write('status.json', JSON.stringify({ agent: meta.agent, repo, state: 'finished' }));
  write('events.jsonl', '{}\n');
  write('report.md', report);
  write('probes.md', companion);
  const exportTo = (destination) => reportExport({ run, destination, cwd: repo, runsRootPath: runsRoot });
  return { root, repo, project, projectName, runsRoot, run, report, companion, meta, write, writeMeta, exportTo };
}

function refusal(result, reason) {
  assert.equal(result.exitCode, 1, result.output);
  assert.match(result.output, reason);
  assert.doesNotMatch(result.output, /[\r\n\u2028\u2029]/);
}

test('paired export publishes the verified companion first and leaves identical exports alone', async (t) => {
  const { repo, report, companion, exportTo } = fixture(t);
  const link = t.mock.method(fs, 'linkSync');
  const destination = `plans/${reportName}`;
  assert.deepEqual(await exportTo(destination), {
    exitCode: 0, output: `Exported report.md from "${runName}" to "${destination}" with "plans/${companionName}".`,
  });
  assert.deepEqual(link.mock.calls.map(({ arguments: [, target] }) => path.basename(target)), [companionName, reportName]);
  assert.deepEqual(fs.readFileSync(path.join(repo, destination)), report);
  assert.deepEqual(fs.readFileSync(path.join(repo, 'plans', companionName)), companion);
  assert.deepEqual(await exportTo(destination), {
    exitCode: 0, output: `Already exported report.md from "${runName}" to "${destination}" with "plans/${companionName}".`,
  });
  assert.equal(link.mock.callCount(), 2);
});

for (const [file, field] of [['report.md', 'report_sha256'], ['probes.md', 'probes_sha256']]) {
  test(`paired export refuses changed ${file}`, async (t) => {
    const { repo, run, exportTo } = fixture(t);
    fs.appendFileSync(path.join(run, file), 'Edited.', 'utf8');
    const result = await exportTo(`plans/${reportName}`);
    assert.equal(result.exitCode, 1, result.output);
    assert.ok(result.output.endsWith(`${file} no longer matches meta.json#${field}.`), result.output);
    assert.deepEqual(fs.readdirSync(repo), []);
  });

  test(`paired export refuses a non-regular ${file} and an invalid ${field}`, async (t) => {
    const { repo, run, meta, writeMeta, exportTo } = fixture(t);
    writeMeta({ ...meta, [field]: `${'a'.repeat(63)}\n` });
    const invalid = await exportTo(`plans/${reportName}`);
    assert.equal(invalid.exitCode, 1, invalid.output);
    assert.ok(invalid.output.endsWith(`${file}: meta.json has an invalid ${field}.`), invalid.output);
    assert.deepEqual(fs.readdirSync(repo), []);

    writeMeta(meta);
    fs.unlinkSync(path.join(run, file));
    fs.mkdirSync(path.join(run, file));
    const directory = await exportTo(`plans/${reportName}`);
    assert.equal(directory.exitCode, 1, directory.output);
    assert.ok(directory.output.endsWith(`Run must contain ${file} as a regular file.`), directory.output);
    assert.deepEqual(fs.readdirSync(repo), []);
  });
}

test('paired export refuses a companion from another run even if its digest is substituted in meta', async (t) => {
  const { repo, meta, write, writeMeta, exportTo } = fixture(t);
  const other = '# Arbiter probes for `other-run`\n\nDifferent evidence.\n';
  write('probes.md', other);
  refusal(await exportTo(`plans/${reportName}`), /probes\.md no longer matches meta\.json#probes_sha256/);
  writeMeta({ ...meta, probes_sha256: digest(other) });
  refusal(await exportTo(`plans/${reportName}`), /report\.md does not attest to the recorded probes\.md SHA-256/);
  assert.deepEqual(fs.readdirSync(repo), []);
});

test('paired export refuses a valid report hash when the report has no companion digest', async (t) => {
  const { repo, meta, write, writeMeta, exportTo } = fixture(t);
  const report = '# Arbiter report\n\n## Probes\n\nNo probes were run.\n';
  write('report.md', report);
  writeMeta({ ...meta, report_sha256: digest(report) });
  refusal(await exportTo(`plans/${reportName}`), /report\.md does not attest to the recorded probes\.md SHA-256/);
  assert.deepEqual(fs.readdirSync(repo), []);
});

test('paired export refuses a missing companion before creating any project directories', async (t) => {
  const { repo, run, exportTo } = fixture(t);
  fs.unlinkSync(path.join(run, 'probes.md'));
  refusal(await exportTo(`plans/${reportName}`), /probes\.md is missing/);
  assert.deepEqual(fs.readdirSync(repo), []);
});

for (const file of [reportName, companionName]) {
  for (const kind of ['different bytes', 'directory', 'outside the recorded repository']) {
    test(`a ${file} conflict (${kind}) leaves the other destination absent`, async (t) => {
      const { root, repo, exportTo } = fixture(t);
      const destination = path.join(repo, file);
      if (kind === 'different bytes') {
        fs.writeFileSync(destination, 'Existing content.', 'utf8');
      } else if (kind === 'directory') {
        fs.mkdirSync(destination);
      } else {
        const outside = path.join(root, 'outside');
        fs.mkdirSync(outside);
        fs.symlinkSync(outside, destination, process.platform === 'win32' ? 'junction' : 'dir');
      }
      const link = t.mock.method(fs, 'linkSync');
      const result = await exportTo(reportName);
      refusal(result, new RegExp(kind));
      assert.ok(result.output.includes(JSON.stringify(file)), result.output);
      assert.equal(link.mock.callCount(), 0);
      assert.deepEqual(fs.readdirSync(repo), [file]);
      if (kind === 'different bytes') assert.equal(fs.readFileSync(destination, 'utf8'), 'Existing content.');
    });
  }
}

test('an interruption reports the in-place companion and a retry installs only the report', async (t) => {
  const { repo, report, companion, exportTo } = fixture(t);
  const link = fs.linkSync;
  const publish = t.mock.method(fs, 'linkSync', (temporary, file) => {
    if (path.basename(file) === reportName) {
      // OW-143 D2 leaves the first file reusable when the report cannot be installed.
      assert.deepEqual(fs.readFileSync(path.join(repo, companionName)), companion);
      throw Object.assign(new Error('Interrupted publication'), { code: 'EIO' });
    }
    return link(temporary, file);
  });
  refusal(await exportTo(reportName), /"decision\.md".*\(EIO\).*"decision\.probes\.md" is already in place/);
  assert.deepEqual(fs.readdirSync(repo), [companionName]);
  assert.equal(publish.mock.callCount(), 2);
  publish.mock.restore();
  const retryLinks = t.mock.method(fs, 'linkSync');
  const retry = await exportTo(reportName);
  assert.equal(retry.exitCode, 0, retry.output);
  assert.deepEqual(retryLinks.mock.calls.map(({ arguments: [, target] }) => path.basename(target)), [reportName]);
  assert.deepEqual(fs.readFileSync(path.join(repo, reportName)), report);
  assert.deepEqual(fs.readFileSync(path.join(repo, companionName)), companion);
});

for (const [label, probesUnavailable] of [
  ['an old inline report', undefined], ['inline fallback with a leftover', { stage: 'verification', reason: 'bytes differ' }],
]) {
  test(`exports ${label} byte for byte with the original output`, async (t) => {
    const { repo, write, writeMeta, exportTo } = fixture(t);
    const inline = Buffer.from('\uFEFF# Arbiter report\r\n\r\n## Probes\r\n\r\n### Probe café\r\n', 'utf8');
    write('report.md', inline);
    writeMeta({ agent: 'codex-arbiter', status: 'OK', report_sha256: digest(inline), probes_unavailable: probesUnavailable });
    assert.deepEqual(await exportTo(reportName), {
      exitCode: 0, output: `Exported report.md from "${runName}" to "${reportName}".`,
    });
    assert.deepEqual(fs.readdirSync(repo), [reportName]);
    assert.deepEqual(fs.readFileSync(path.join(repo, reportName)), inline);
  });
}

for (const manual of [false, true]) {
  test(`${manual ? 'manual' : 'automatic'} transport cleanup retains both exportable evidence files`, async (t) => {
    const { repo, project, projectName, runsRoot, run, report, companion, exportTo } = fixture(t);
    const now = Date.parse('2026-08-06T12:00:00.000Z');
    if (manual) {
      const result = await prune([projectName, runName, '--force'], {
        runsRootPath: runsRoot, now, home: { judge, retention }, isTTY: true, prompt: () => true,
      });
      assert.equal(result.exitCode, 0, result.output);
    } else {
      assert.deepEqual(retention.cleanupRetention(project, { enabled: true, days: 30 }, { now }),
        { bytes_freed: 3, runs: 1, days: 30 });
    }
    assert.equal(fs.existsSync(path.join(run, 'events.jsonl')), false);
    assert.deepEqual(fs.readFileSync(path.join(run, 'report.md')), report);
    assert.deepEqual(fs.readFileSync(path.join(run, 'probes.md')), companion);
    const result = await exportTo(reportName);
    assert.equal(result.exitCode, 0, result.output);
    assert.deepEqual(fs.readFileSync(path.join(repo, reportName)), report);
    assert.deepEqual(fs.readFileSync(path.join(repo, companionName)), companion);
  });
}
