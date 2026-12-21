/** Verifies prune execution guards, four scopes, reports, and chain survivability. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { prune } from '../../cli/prune.mjs';
import { chainRuns } from '../../src/home/lib/meta/chain.mjs';
import * as judge from '../../src/home/lib/meta/run-rows.mjs';
import * as retention from '../../src/home/lib/retention.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const NOW = Date.parse('2026-08-06T12:00:00.000Z');
const home = { judge, retention, retentionConfig: { enabled: true, days: 30 } };
const TRANSPORT = ['events.jsonl', 'stderr.log', 'raw.log'];
const KEEP = ['meta.json', 'report.md', 'result.json', 'state-before.txt', 'state-after.txt', 'git-before.txt', 'git-after.txt', 'diff.stat', 'status.json', 'worker.json', 'schema.json', 'task.md', 'reply.txt'];

function fixture(t) {
  const root = makeTempTree('prune-command-');
  t.after(() => removeTempTree(root));
  return root;
}

function makeRun(root, project, run, extra = {}) {
  const dir = path.join(root, project, run);
  fs.mkdirSync(dir, { recursive: true });
  for (const name of TRANSPORT) fs.writeFileSync(path.join(dir, name), `${name}\n`);
  for (const name of KEEP) {
    // OW-098 protects malformed status files because they can hide a settlement marker.
    fs.writeFileSync(path.join(dir, name), name === 'status.json' ? '{}\n' : `${name}\n`, 'utf8');
  }
  for (const [name, value] of Object.entries(extra)) fs.writeFileSync(path.join(dir, name), value);
  return dir;
}

function options(root, prompt = () => true) {
  return { runsRootPath: root, now: NOW, isTTY: true, prompt, home };
}

function assertGentleResult(dir, result) {
  assert.equal(result.exitCode, 0);
  for (const name of TRANSPORT) assert.equal(fs.existsSync(path.join(dir, name)), false, name);
  for (const name of KEEP) assert.equal(fs.existsSync(path.join(dir, name)), true, name);
  assert.match(result.output, /Space freed:/);
}

test('single-run gentle prune removes transport only and returns success', async (t) => {
  const root = fixture(t);
  const run = '2026-07-01_090000_single';
  const dir = makeRun(root, 'alpha', run);

  const result = await prune(['alpha', run, '--force'], options(root));

  assertGentleResult(dir, result);
});

test('single-run purge removes the entire run folder', async (t) => {
  const root = fixture(t);
  const run = 'manual-run';
  const dir = makeRun(root, 'alpha', run);

  const result = await prune(['alpha', run, '--purge', '-f'], options(root));

  assert.equal(result.exitCode, 0);
  assert.equal(fs.existsSync(dir), false);
  assert.match(result.output, new RegExp(dir.replaceAll('\\', '\\\\')));
});

test('purge refuses a project junction installed before execution', async (t) => {
  const tree = fixture(t);
  const root = path.join(tree, 'runs');
  const outside = path.join(tree, 'outside');
  fs.mkdirSync(root);
  makeRun(root, 'alpha', 'manual-run');
  const run = makeRun(outside, 'alpha', 'manual-run');
  const project = path.join(root, 'alpha');
  const movedProject = path.join(tree, 'planned-alpha');
  const outsideProject = path.join(outside, 'alpha');

  const result = await prune(['alpha', 'manual-run', '--purge', '--force'], options(root, () => {
    fs.renameSync(project, movedProject);
    fs.symlinkSync(outsideProject, project, 'junction');
    return true;
  }));

  assert.equal(result.exitCode, 1);
  assert.ok(result.output.includes(`refusing to delete through a link: ${project}`));
  for (const name of [...TRANSPORT, ...KEEP]) assert.equal(fs.existsSync(path.join(run, name)), true, name);
});

test('whole-project gentle prune visits every old run and leaves project folders', async (t) => {
  const root = fixture(t);
  const first = makeRun(root, 'alpha', '2026-07-01_090000_first');
  const second = makeRun(root, 'alpha', '2026-07-02_090000_second');

  const result = await prune(['alpha', '-f'], options(root));

  assertGentleResult(first, result);
  for (const name of TRANSPORT) assert.equal(fs.existsSync(path.join(second, name)), false, name);
  assert.equal(fs.existsSync(path.join(root, 'alpha')), true);
});

test('whole-project purge refuses to remove the project folder', async (t) => {
  const root = fixture(t);
  const dir = makeRun(root, 'alpha', '2026-07-01_090000_old');

  const result = await prune(['alpha', '--purge', '--force'], options(root));

  assert.equal(result.exitCode, 1);
  assert.match(result.output, /Whole-project purge is disabled because a run can register during deletion/);
  for (const file of [...TRANSPORT, ...KEEP]) assert.equal(fs.existsSync(path.join(dir, file)), true, file);
});

for (const [name, runFlags, targetPaths] of [
  ['gentle run prune', ['manual-run'], (dir) => TRANSPORT.map((file) => path.join(dir, file))],
  ['run purge', ['manual-run', '--purge'], (dir) => [dir]],
  ['project purge', ['--purge']],
]) {
  for (const [format, throws] of [['plain', false], ['json', false], ['json', true]]) {
    const reason = throws ? 'a judge read error' : 'a newly kept run';
    const projectPurge = name === 'project purge';
    test(`${name} ${projectPurge ? 'refuses before' : 'reports'} ${reason} in ${format} output`, async (t) => {
      const root = fixture(t);
      const dir = makeRun(root, 'alpha', 'manual-run');
      const error = 'run may still be alive or could not be re-checked; nothing deleted';
      const order = [];
      const commandOptions = options(root, () => { order.push('confirm'); return true; });
      commandOptions.home = {
        retention,
        judge: {
          ...judge,
          projectRunRows(...args) {
            order.push('judge');
            return judge.projectRunRows(...args);
          },
          createPruneSnapshot(projects) {
            const snapshot = judge.createPruneSnapshot(projects);
            return { ...snapshot, recheckRun() {
              order.push('recheck');
              if (throws) throw new Error('judge read failed');
              return { keep: true };
            } };
          },
        },
      };
      const flags = format === 'json' ? ['--json'] : [];
      const result = await prune(['alpha', ...runFlags, '-f', ...flags], commandOptions);
      assert.deepEqual(order, projectPurge ? [] : ['judge', 'confirm', 'recheck']);
      assert.equal(result.exitCode, 1);
      assert.equal(fs.existsSync(dir), true);
      for (const file of [...TRANSPORT, ...KEEP]) assert.equal(fs.existsSync(path.join(dir, file)), true, file);
      if (projectPurge) {
        const payload = format === 'json' ? JSON.parse(result.output) : { status: 'error', error: result.output };
        assert.deepEqual(Object.keys(payload), ['status', 'error']);
        assert.equal(payload.status, 'error');
        assert.match(payload.error, /Whole-project purge is disabled because a run can register during deletion/);
        return;
      }
      const targets = targetPaths(dir);
      if (format === 'json') {
        const payload = JSON.parse(result.output);
        assert.equal(payload.status, 'failed');
        assert.deepEqual(payload.failed, targets.map((target) => ({ target, error })));
        assert.deepEqual(payload.removed, []);
        assert.equal(payload.bytesFreed, 0);
      } else {
        for (const target of targets) assert.ok(result.output.includes(`${target}: ${error}`));
      }
    });
  }
}

test('a run missing at the target recheck fails the action', async (t) => {
  const root = fixture(t);
  const run = 'manual-run';
  const dir = makeRun(root, 'alpha', run);
  const moved = path.join(root, run);

  const result = await prune(['alpha', run, '--purge', '-f'], options(root, () => {
    fs.renameSync(dir, moved);
    return true;
  }));

  assert.equal(result.exitCode, 1);
  assert.ok(result.output.includes(`${dir}: run may still be alive or could not be re-checked; nothing deleted`));
  for (const name of TRANSPORT) assert.equal(fs.existsSync(path.join(moved, name)), true, name);
});

test('project purge refuses before confirmation can introduce an unplanned run folder', async (t) => {
  const root = fixture(t);
  const planned = makeRun(root, 'alpha', 'planned');
  let unplanned;

  const result = await prune(['alpha', '--purge', '-f'], options(root, () => {
    unplanned = makeRun(root, 'alpha', 'unplanned');
    return true;
  }));

  assert.equal(result.exitCode, 1);
  assert.match(result.output, /Whole-project purge is disabled because a run can register during deletion/);
  assert.equal(unplanned, undefined);
  for (const name of [...TRANSPORT, ...KEEP]) assert.equal(fs.existsSync(path.join(planned, name)), true, name);
});

test('each action rechecks its run after the preceding action deletes its targets', async (t) => {
  const root = fixture(t);
  const first = makeRun(root, 'alpha', '2026-07-01_090000_first');
  const secondRun = '2026-07-02_090000_second';
  const second = makeRun(root, 'alpha', secondRun);
  const firstEventLog = path.join(first, TRANSPORT[0]);
  const observations = [];
  const result = await prune(['alpha', '-f'], {
    ...options(root),
    home: {
      ...home,
      judge: {
        ...judge,
        createPruneSnapshot(projects) {
          const snapshot = judge.createPruneSnapshot(projects);
          return { ...snapshot, recheckRun(dir) {
            const firstLogExists = fs.existsSync(firstEventLog);
            observations.push([dir, firstLogExists]);
            return dir === second ? { keep: !firstLogExists } : snapshot.recheckRun(dir);
          } };
        },
      },
    },
  });
  assert.deepEqual(observations, [[first, true], [second, false]]);
  assert.equal(result.exitCode, 1);
  for (const name of TRANSPORT) {
    assert.equal(fs.existsSync(path.join(first, name)), false, name);
    assert.equal(fs.existsSync(path.join(second, name)), true, name);
  }
});
test('all-projects gently removes old transport without accepting purge', async (t) => {
  const root = fixture(t);
  const alpha = makeRun(root, 'alpha', '2026-07-01_090000_old');
  const beta = makeRun(root, 'beta', '2026-07-01_090001_old');

  const result = await prune(['--all-projects', '--force'], options(root));

  assertGentleResult(alpha, result);
  for (const name of TRANSPORT) assert.equal(fs.existsSync(path.join(beta, name)), false, name);
  assert.equal(fs.existsSync(path.join(root, 'alpha')), true);
  assert.equal(fs.existsSync(path.join(root, 'beta')), true);
});

test('dry run and force execution name the same targets', async (t) => {
  const root = fixture(t);
  const run = '2026-07-01_090000_agreement';
  const dir = makeRun(root, 'alpha', run);

  const dry = await prune(['alpha', run], options(root));
  assert.equal(dry.exitCode, 0);
  assert.match(dry.output, /Nothing was deleted/);
  for (const name of TRANSPORT) {
    const target = path.join(dir, name);
    assert.equal(fs.existsSync(target), true);
    assert.match(dry.output, new RegExp(target.replaceAll('\\', '\\\\')));
  }

  const forced = await prune(['alpha', run, '-f'], options(root));
  assert.equal(forced.exitCode, 0);
  for (const name of TRANSPORT) {
    const target = path.join(dir, name);
    assert.match(forced.output, new RegExp(target.replaceAll('\\', '\\\\')));
    assert.equal(fs.existsSync(target), false);
  }
});

test('declined confirmation deletes nothing', async (t) => {
  const root = fixture(t);
  const dir = makeRun(root, 'alpha', '2026-07-01_090000_declined');

  const result = await prune(['alpha', '2026-07-01_090000_declined', '-f'], options(root, () => false));

  assert.equal(result.exitCode, 1);
  assert.match(result.output, /no files were deleted/);
  for (const name of [...TRANSPORT, ...KEEP]) assert.equal(fs.existsSync(path.join(dir, name)), true, name);
});

test('no TTY refuses regardless of force and never calls the prompt', async (t) => {
  const root = fixture(t);
  const dir = makeRun(root, 'alpha', '2026-07-01_090000_no-tty');
  let prompted = false;

  const result = await prune(['alpha', '2026-07-01_090000_no-tty', '--force'], {
    ...options(root),
    isTTY: false,
    prompt: () => { prompted = true; return true; },
  });

  assert.equal(result.exitCode, 1);
  assert.match(result.output, /No TTY/);
  assert.match(result.output, /deletion is an operator action/);
  assert.equal(prompted, false);
  for (const name of TRANSPORT) assert.equal(fs.existsSync(path.join(dir, name)), true, name);
});

test('all-projects purge is refused in code before deletion', async (t) => {
  const root = fixture(t);
  const dir = makeRun(root, 'alpha', '2026-07-01_090000_refused');

  const result = await prune(['--all-projects', '--purge', '--force'], options(root));

  assert.equal(result.exitCode, 2);
  assert.match(result.output, /cannot be combined with --purge/);
  assert.equal(fs.existsSync(dir), true);
});

test('gentle prune leaves the run chain and tree snapshots readable', async (t) => {
  const root = fixture(t);
  const repo = path.join(root, 'repo');
  const first = '2026-07-01_090000_chain';
  const second = '2026-07-02_090000_chain';
  for (const [run, started] of [[first, '2026-07-01T09:00:00.000Z'], [second, '2026-07-02T09:00:00.000Z']]) {
    makeRun(root, 'alpha', run, {
      'status.json': JSON.stringify({ repo, slug: 'chain', started_at: started }),
      'state-before.txt': `before-${run}`,
      'state-after.txt': `after-${run}`,
    });
  }
  const result = await prune(['alpha', '-f'], options(root));

  assert.equal(result.exitCode, 0);
  assert.deepEqual(chainRuns(path.join(root, 'alpha'), repo, 'codex-build', 'chain'), [first, second]);
  assert.equal(fs.readFileSync(path.join(root, 'alpha', first, 'state-before.txt'), 'utf8'), `before-${first}`);
  assert.equal(fs.readFileSync(path.join(root, 'alpha', second, 'state-after.txt'), 'utf8'), `after-${second}`);
});

test('--json returns a machine-readable plan and report', async (t) => {
  const root = fixture(t);
  const run = '2026-07-01_090000_json';
  const dir = makeRun(root, 'alpha', run);

  const plan = await prune(['alpha', run, '--json'], options(root));
  const forced = await prune(['alpha', run, '--json', '--force'], options(root));

  assert.equal(JSON.parse(plan.output).status, 'plan');
  assert.equal(JSON.parse(forced.output).status, 'completed');
  assert.deepEqual(JSON.parse(forced.output).removed, TRANSPORT.map((name) => path.join(dir, name)));
});

test('usage refusal keeps prune help inside a single JSON error document', async (t) => {
  const root = fixture(t);

  const result = await prune(['alpha', '--bogus', '--json'], options(root));
  const payload = JSON.parse(result.output);

  assert.equal(result.exitCode, 2);
  assert.equal(payload.status, 'error');
  assert.equal(payload.error, 'llm-bridge prune: unknown option "--bogus"\nRun llm-bridge prune -h for usage.');
});

test('plain usage refusal ends with prune help', async (t) => {
  const root = fixture(t);

  const result = await prune(['alpha', '--bogus'], options(root));

  assert.equal(result.exitCode, 2);
  assert.equal(result.output.endsWith('Run llm-bridge prune -h for usage.'), true);
});

test('a missing installed judge fails before planning or deleting even with force', async (t) => {
  const root = fixture(t);
  const homeRoot = fixture(t);
  const run = '2026-07-01_090000_missing-judge';
  const dir = makeRun(root, 'alpha', run);
  const commandOptions = { runsRootPath: root, homeRoot, now: NOW, isTTY: true, prompt: () => true };

  for (const flags of [[], ['-f']]) {
    const plain = await prune(['alpha', run, ...flags], commandOptions);
    assert.equal(plain.exitCode, 1);
    assert.match(plain.output, /^[^\r\n]+Run llm-bridge update\.$/);

    const json = await prune(['alpha', run, ...flags, '--json'], commandOptions);
    assert.equal(json.exitCode, 1);
    assert.deepEqual(JSON.parse(json.output), { status: 'error', error: plain.output });
    for (const name of [...TRANSPORT, ...KEEP]) assert.equal(fs.existsSync(path.join(dir, name)), true, name);
  }
});

test('inventory mismatches fail prune planning before deletion', async (t) => {
  const root = fixture(t);
  const run = '2026-07-01_090000_unjudged';
  const dir = makeRun(root, 'alpha', run);
  const commandOptions = {
    ...options(root),
    home: { judge: { ...judge, projectRunRows: () => [] }, retention },
  };

  const result = await prune(['alpha', run, '-f', '--json'], commandOptions);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(JSON.parse(result.output), {
    status: 'error',
    error: 'Project "alpha" has 1 run folders and 0 judge rows with mismatched names. Run llm-bridge update.',
  });
  for (const name of [...TRANSPORT, ...KEEP]) assert.equal(fs.existsSync(path.join(dir, name)), true, name);
});
