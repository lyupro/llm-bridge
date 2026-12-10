/** Guards OW-098 settlement protection across prune confirmation and reporting. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { prune } from '../../cli/prune.mjs';
import * as judge from '../../src/home/lib/meta/run-rows.mjs';
import * as retention from '../../src/home/lib/retention.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const PROJECT = 'alpha';
const RUN = '2026-07-01_090000_attempt';
const SIBLING = '2026-07-01_100000_sibling';
const TRANSPORT = ['events.jsonl', 'stderr.log'];
const CLEAR = { protected: false, reason: 'legacy' };
const UNRECEIPTED = { protected: true, reason: 'unreceipted' };

function makeRun(projectDir, run) {
  const dir = path.join(projectDir, run);
  fs.mkdirSync(dir, { recursive: true });
  for (const name of TRANSPORT) fs.writeFileSync(path.join(dir, name), 'log\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'status.json'), '{}\n', 'utf8');
  return dir;
}

function options(root, settlementCleanupProtection) {
  return {
    runsRootPath: root,
    now: Date.parse('2026-08-06T12:00:00.000Z'),
    isTTY: true,
    prompt: () => true,
    home: {
      judge,
      retention: { ...retention, settlementCleanupProtection },
      retentionConfig: { enabled: true, days: 30 },
    },
  };
}

function transportTargets(dir) {
  return TRANSPORT.map((name) => path.join(dir, name));
}

function assertRunIntact(dir) {
  for (const target of transportTargets(dir)) assert.equal(fs.readFileSync(target, 'utf8'), 'log\n');
  assert.equal(fs.readFileSync(path.join(dir, 'status.json'), 'utf8'), '{}\n');
}

function protectedLine(run) {
  return `Protected run ${run} in project ${PROJECT} (unreceipted); its settlement is not final, so it was left alone.`;
}

test('dry run lists every protected candidate before the space total and plans the clear sibling as usual', async () => {
  const root = makeTempTree('prune-protection-');
  const project = path.join(root, PROJECT);
  const attempts = [RUN, '2026-07-01_093000_second'];
  const protectedDirs = attempts.map((run) => makeRun(project, run));
  const sibling = makeRun(project, SIBLING);
  const commandOptions = options(root, (dir) => protectedDirs.includes(dir) ? UNRECEIPTED : CLEAR);

  const plain = await prune([PROJECT], commandOptions);
  const json = await prune([PROJECT, '--json'], commandOptions);

  assert.equal(plain.exitCode, 0);
  assert.equal(json.exitCode, 0);
  const lines = plain.output.split('\n');
  assert.deepEqual(lines.filter((line) => line.startsWith('Protected run ')), attempts.map(protectedLine));
  const spaceIndex = lines.indexOf('Space to free: 8 B.');
  assert.deepEqual(lines.slice(spaceIndex - attempts.length, spaceIndex), attempts.map(protectedLine));
  assert.deepEqual(lines.filter((line) => line.startsWith('Would remove ')),
    transportTargets(sibling).map((target) => `Would remove ${target}`));
  const payload = JSON.parse(json.output);
  assert.deepEqual(payload.protected, attempts.map((run) => ({ project: PROJECT, run, reason: 'unreceipted' })));
  assert.deepEqual(payload.actions, [{
    kind: 'run', strategy: 'gentle', project: PROJECT, run: SIBLING, targets: transportTargets(sibling), bytes: 8,
  }]);
  for (const dir of [...protectedDirs, sibling]) assertRunIntact(dir);
});

for (const status of ['completed', 'refused', 'cancelled', 'error']) {
  test(`forced prune carries the planned protection into the ${status} JSON payload`, async () => {
    const root = makeTempTree('prune-protection-');
    const project = path.join(root, PROJECT);
    const protectedDir = makeRun(project, RUN);
    const sibling = makeRun(project, SIBLING);
    const commandOptions = options(root, (dir) => dir === protectedDir ? UNRECEIPTED : CLEAR);
    commandOptions.isTTY = status !== 'refused';
    commandOptions.prompt = () => {
      if (status === 'refused') assert.fail('refused prune prompted');
      if (status === 'error') throw new Error('test prompt failed');
      return status !== 'cancelled';
    };

    const result = await prune([PROJECT, '-f', '--json'], commandOptions);

    assert.equal(result.exitCode, status === 'completed' ? 0 : 1);
    const payload = JSON.parse(result.output);
    assert.equal(payload.status, status);
    assert.deepEqual(payload.protected, [{ project: PROJECT, run: RUN, reason: 'unreceipted' }]);
    assertRunIntact(protectedDir);
    if (status === 'completed') {
      assert.deepEqual(payload.removed, transportTargets(sibling));
      makeRun(project, SIBLING);
      const plain = await prune([PROJECT, '-f'], commandOptions);
      assert.equal(plain.exitCode, 0);
      assert.equal(plain.output.split('\n').slice(-2).join('\n'), `${protectedLine(RUN)}\nSpace freed: 8 B.`);
    } else {
      assert.deepEqual(payload.removed, []);
      assertRunIntact(sibling);
    }
  });
}

for (const reason of ['unreceipted', 'uninspectable']) {
  test(`gentle prune protects the whole action after confirmation (${reason}) and still prunes its sibling`, async () => {
    const root = makeTempTree('prune-protection-');
    const project = path.join(root, PROJECT);
    const attempt = makeRun(project, RUN);
    const sibling = makeRun(project, SIBLING);
    let confirmed = false;
    const commandOptions = options(root, (dir) => {
      if (!confirmed || dir !== attempt) return CLEAR;
      if (reason === 'uninspectable') throw new Error('test protection read failed');
      return UNRECEIPTED;
    });
    commandOptions.prompt = (_question, action) => {
      if (action.run === SIBLING) confirmed = true;
      return true;
    };

    const result = await prune([PROJECT, '-f', '--json'], commandOptions);

    assert.equal(result.exitCode, 1);
    const payload = JSON.parse(result.output);
    assert.equal(payload.status, 'failed');
    assert.equal(Object.hasOwn(payload, 'protected'), false);
    assert.deepEqual(payload.failed, transportTargets(attempt).map((target) => ({
      target, error: `attempt became protected (${reason}); nothing deleted`,
    })));
    assertRunIntact(attempt);
    assert.deepEqual(payload.removed, transportTargets(sibling));
    assert.equal(payload.bytesFreed, 8);
    for (const target of transportTargets(sibling)) assert.equal(fs.existsSync(target), false);
    assert.equal(fs.readFileSync(path.join(sibling, 'status.json'), 'utf8'), '{}\n');
  });
}

for (const scope of ['run', 'project']) {
  const timing = scope === 'run' ? 'after a protected attempt is added during confirmation' : 'before a protected attempt can be added during confirmation';
  test(`${scope} purge refuses ${timing}`, async () => {
    const root = makeTempTree('prune-protection-');
    const project = path.join(root, PROJECT);
    const run = makeRun(project, RUN);
    const archive = path.join(run, 'archive');
    const nested = path.join(archive, SIBLING);
    const scopeArgs = scope === 'run' ? [PROJECT, RUN] : [PROJECT];
    const commandOptions = options(root, (dir) => dir === nested ? UNRECEIPTED : CLEAR);
    commandOptions.prompt = () => {
      makeRun(archive, SIBLING);
      return true;
    };

    const result = await prune([...scopeArgs, '--purge', '-f', '--json'], commandOptions);

    assert.equal(result.exitCode, 1);
    const payload = JSON.parse(result.output);
    assertRunIntact(run);
    if (scope === 'project') {
      assert.deepEqual(Object.keys(payload), ['status', 'error']);
      assert.equal(payload.status, 'error');
      assert.match(payload.error, /Whole-project purge is disabled because a run can register during deletion/);
      assert.equal(fs.existsSync(nested), false);
      return;
    }
    assert.equal(payload.status, 'failed');
    assert.deepEqual(payload.removed, []);
    assert.equal(payload.bytesFreed, 0);
    assert.equal(payload.failed.length, 1);
    assert.equal(payload.failed[0].target, run);
    assert.match(payload.failed[0].error, /1 protected attempt/);
    assert.ok(payload.failed[0].error.includes(`"${nested}" (unreceipted)`));
    assertRunIntact(nested);
  });
}

for (const scope of ['project', 'run']) {
  const timing = scope === 'project' ? 'before confirmation can make' : 'after confirmation makes';
  test(`${scope} purge refuses ${timing} a subtree unreadable`, async (t) => {
    const root = makeTempTree('prune-protection-');
    const project = path.join(root, PROJECT);
    const run = makeRun(project, RUN);
    const nested = makeRun(path.join(run, 'archive'), SIBLING);
    const commandOptions = options(root, () => CLEAR);
    const { readdirSync } = fs;
    commandOptions.prompt = t.mock.fn(() => {
      // OW-098 requires purge to fail closed regardless of the test host's directory permissions.
      t.mock.method(fs, 'readdirSync', (dir, ...args) => {
        if (dir === nested) throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
        return readdirSync(dir, ...args);
      });
      return true;
    });
    const scopeArgs = scope === 'project' ? [PROJECT] : [PROJECT, RUN];

    const result = await prune([...scopeArgs, '--purge', '-f', '--json'], commandOptions);

    assert.equal(result.exitCode, 1);
    assert.equal(commandOptions.prompt.mock.callCount(), scope === 'project' ? 0 : 1);
    assertRunIntact(run);
    assertRunIntact(nested);
    const payload = JSON.parse(result.output);
    if (scope === 'project') {
      assert.deepEqual(Object.keys(payload), ['status', 'error']);
      assert.equal(payload.status, 'error');
      assert.match(payload.error, /Whole-project purge is disabled because a run can register during deletion/);
      return;
    }
    assert.equal(payload.status, 'failed');
    assert.deepEqual(payload.removed, []);
    assert.equal(payload.bytesFreed, 0);
    assert.deepEqual(payload.failed, [{ target: run, error: `unreadable path "${nested}"; nothing deleted` }]);
  });
}

test('clear plans and executions preserve the original text and JSON with the home rule or a never-protected stub', async () => {
  const root = makeTempTree('prune-protection-');
  const project = path.join(root, PROJECT);
  const dir = makeRun(project, RUN);
  const targets = transportTargets(dir);
  const base = {
    scope: 'project', strategy: 'gentle', project: PROJECT, run: null, olderThan: '30d', note: null,
    actions: [{ kind: 'run', strategy: 'gentle', project: PROJECT, run: RUN, targets, bytes: 8 }],
    bytes: 8,
  };
  const command = `llm-bridge prune ${PROJECT} -f`;
  const planText = [
    'Prune plan: gentle project.', 'Age filter: older than 30d (folder name date).',
    ...targets.map((target) => `Would remove ${target}`),
    'Space to free: 8 B.', 'Nothing was deleted.', `To execute: ${command}`,
  ].join('\n');
  const reportText = ['Prune completed.', 'Removed:', ...targets.map((target) => `  ${target}`),
    'Space freed: 8 B.'].join('\n');
  const cases = [
    [[], planText],
    [['--json'], JSON.stringify({ status: 'plan', ...base, command }, null, 2)],
    [['-f'], reportText],
    [['-f', '--json'], JSON.stringify({ ...base, status: 'completed', removed: targets, bytesFreed: 8, failed: [] }, null, 2)],
  ];

  for (const [flags, expected] of cases) {
    makeRun(project, RUN);
    const normal = await prune([PROJECT, ...flags], options(root, retention.settlementCleanupProtection));
    makeRun(project, RUN);
    const stubbed = await prune([PROJECT, ...flags], options(root, () => CLEAR));

    assert.deepEqual(normal, stubbed);
    assert.deepEqual(normal, { exitCode: 0, output: expected });
    if (flags.includes('--json')) assert.equal(Object.hasOwn(JSON.parse(normal.output), 'protected'), false);
  }
});
