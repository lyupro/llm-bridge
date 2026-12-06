import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { gitEvidence } from '../../src/home/lib/runner/git-evidence.mjs';
import { gitEnv, gitExecutable } from '../../src/home/lib/runner/git-exec.mjs';
import { withTempTree } from '../temp-tree.mjs';

const WHOLE = { kind: 'whole' };
const SCOPE = { kind: 'listed', list: ['scope'] };
const DATE = '2001-01-01T00:00:00+00:00';
const AUTHOR = 'Git policy test <test@example.invalid>';
const OPERATIONS = {
  status: {}, 'diff-head': {}, 'diff-base': { base: 'HEAD' }, show: { commit: 'HEAD' }, log: { count: 1 },
};

function fixtureGit(repo, args) {
  const executable = gitExecutable();
  assert.ok(executable, 'Git is required for the marker witness');
  const env = { ...gitEnv(), GIT_AUTHOR_DATE: DATE, GIT_COMMITTER_DATE: DATE };
  const result = spawnSync(executable, ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true, env });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(repo, file, content) {
  const target = path.join(repo, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

function config(repo, key, value) {
  fixtureGit(repo, ['config', '--local', key, value]);
}

function init(repo) {
  fixtureGit(repo, ['init', '--quiet', '--object-format=sha1']);
  config(repo, 'core.autocrlf', 'false');
  config(repo, 'core.abbrev', '7');
}

function commit(repo, message) {
  fixtureGit(repo, ['-c', 'user.name=Git policy test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', message]);
  return fixtureGit(repo, ['rev-parse', 'HEAD']);
}

function evidence(repo, operation, operands, paths = WHOLE, limits) {
  return gitEvidence({ repo, paths, operation, operands, limits });
}

function unavailable(operation, reason) {
  return { ok: false, outcome: 'git-evidence-unavailable', operation, reason };
}

function assertOutput(result, operation, output) {
  assert.deepEqual(result, { ok: true, operation, output });
}

function shortBlob(line) {
  return createHash('sha1').update(`blob ${Buffer.byteLength(line) + 1}\0${line}\n`).digest('hex').slice(0, 7);
}

function patch(file, before, after) {
  return `diff --git a/${file} b/${file}\nindex ${shortBlob(before)}..${shortBlob(after)} 100644\n` +
    `--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-${before}\n+${after}\n`;
}

test('the five operations return exact scoped status, patches and history', () =>
  withTempTree('git-evidence-operations-', (repo) => {
    init(repo);
    write(repo, 'scope/staged.txt', 'staged base\n');
    write(repo, 'scope/working.txt', 'working base\n');
    write(repo, 'scope-other/private.txt', 'private base\n');
    fixtureGit(repo, ['add', '--all']);
    const base = commit(repo, 'Initial evidence files');

    write(repo, 'scope/staged.txt', 'staged in history\n');
    write(repo, 'scope-other/private.txt', 'private history\n');
    fixtureGit(repo, ['add', '--all']);
    const change = commit(repo, 'Update evidence files');
    fixtureGit(repo, ['-c', 'user.name=Git policy test', '-c', 'user.email=test@example.invalid',
      'tag', '--annotate', '--no-sign', '-m', 'Evidence tag', 'review']);
    write(repo, 'scope-other/private.txt', 'second private history\n');
    fixtureGit(repo, ['add', '--all']);
    commit(repo, 'Update private history');

    write(repo, 'scope/staged.txt', 'staged now\n');
    fixtureGit(repo, ['add', '--', 'scope/staged.txt']);
    write(repo, 'scope/working.txt', 'working now\n');
    write(repo, 'scope/nested/new.txt', 'untracked\n');
    write(repo, 'scope-other/private.txt', 'working outside scope\n');
    const scopedStatus = 'M  scope/staged.txt\0 M scope/working.txt\0?? scope/nested/new.txt\0';
    assertOutput(evidence(repo, 'status', {}, SCOPE), 'status', scopedStatus);
    assertOutput(evidence(repo, 'status'), 'status', ` M scope-other/private.txt\0${scopedStatus}`);
    assertOutput(evidence(repo, 'status', { paths: ['scope/nested'] }, SCOPE), 'status', '?? scope/nested/new.txt\0');
    assertOutput(evidence(repo, 'diff-head', {}, SCOPE), 'diff-head',
      patch('scope/staged.txt', 'staged in history', 'staged now') +
      patch('scope/working.txt', 'working base', 'working now'));

    const historicalPatch = patch('scope/staged.txt', 'staged base', 'staged in history');
    assertOutput(evidence(repo, 'diff-base', { base: base.slice(0, 12) }, SCOPE), 'diff-base', historicalPatch);
    assertOutput(evidence(repo, 'show', { commit: 'review', paths: ['scope/staged.txt'] }, SCOPE), 'show',
      `commit ${change}\nAuthor: ${AUTHOR}\nDate:   Mon Jan 1 00:00:00 2001 +0000\n\n` +
      `    Update evidence files\n\n${historicalPatch}`);
    assertOutput(evidence(repo, 'log', { count: 1 }, SCOPE), 'log', `${change} Update evidence files\n`);
    assertOutput(evidence(repo, 'log', { count: 100 }, SCOPE), 'log',
      `${change} Update evidence files\n${base} Initial evidence files\n`);
  }));

test('pathspecs are literal and status cannot expose an out-of-scope rename source', () =>
  withTempTree('git-evidence-literal-', (repo) => {
    init(repo);
    write(repo, 'private.txt', 'private rename source\n');
    fixtureGit(repo, ['add', '--all']);
    commit(repo, 'Initialize rename fixture');
    config(repo, 'status.renames', 'true');
    write(repo, 'scope/[xy].txt', 'literal bracket name\n');
    write(repo, 'scope/x.txt', 'glob witness\n');
    fixtureGit(repo, ['mv', '--', 'private.txt', 'scope/incoming.txt']);
    assertOutput(evidence(repo, 'status', { paths: ['scope/[xy].txt'] }), 'status', '?? scope/[xy].txt\0');
    assertOutput(evidence(repo, 'status', {}, SCOPE), 'status',
      'A  scope/incoming.txt\0?? scope/[xy].txt\0?? scope/x.txt\0');
  }));

function activateCanaries(tree, repo, file, name) {
  const counter = path.join(tree, `${name}-counter`);
  const script = path.join(tree, `${name}-count-driver.cjs`);
  const shellQuote = (value) => `'${value.replaceAll(path.sep, '/').replaceAll("'", "'\\''")}'`;
  fs.writeFileSync(script, `require('node:fs').appendFileSync(${JSON.stringify(counter)}, '1', 'utf8');\n` +
    'if (process.argv.length === 2) process.stdin.pipe(process.stdout);\n', 'utf8');
  const command = `${shellQuote(process.execPath)} ${shellQuote(script)}`;
  config(repo, 'filter.marker.clean', command);
  config(repo, 'filter.marker.required', 'true');
  config(repo, 'diff.marker.textconv', command);
  const blob = fixtureGit(repo, ['rev-parse', `HEAD:${file}`]);
  // As in the D25 child test, force a content read without changing the indexed blob.
  fixtureGit(repo, ['update-index', '--cacheinfo', `100644,${blob},${file}`]);
  write(repo, file, `${name} uncommitted content with a different size\n`);
  fixtureGit(repo, ['status', '--porcelain']);
  assert.ok(fs.statSync(counter).size > 0, 'raw status must run the clean filter');
  fs.writeFileSync(counter, '', 'utf8');
  // The committed-blob witnesses need no smudge filter when Git makes temporary copies.
  const optionalFilter = ['-c', 'filter.marker.required=false'];
  fixtureGit(repo, [...optionalFilter, 'diff', '--no-ext-diff', 'HEAD~', 'HEAD', '--', file]);
  assert.ok(fs.statSync(counter).size > 0, 'raw diff must run textconv');
  fs.writeFileSync(counter, '', 'utf8');
  config(repo, 'diff.marker.command', command);
  fixtureGit(repo, [...optionalFilter, 'diff', '--ext-diff', '--no-textconv', 'HEAD~', 'HEAD', '--', file]);
  assert.ok(fs.statSync(counter).size > 0, 'raw diff must run the external diff driver');
  fs.writeFileSync(counter, '', 'utf8');
  return counter;
}

test('all evidence operations suppress parent and child drivers and report gitlink changes', () =>
  withTempTree('git-evidence-drivers-', (tree) => {
    const source = path.join(tree, 'source');
    const parent = path.join(tree, 'parent');
    fs.mkdirSync(source);
    fs.mkdirSync(parent);
    init(source);
    write(source, '.gitattributes', 'child.txt filter=marker diff=marker\n');
    write(source, 'child.txt', 'child base\n');
    fixtureGit(source, ['add', '--all']);
    const childBase = commit(source, 'Initialize child');
    write(source, 'child.txt', 'child second\n');
    fixtureGit(source, ['add', '--all']);
    const childHead = commit(source, 'Update child');

    init(parent);
    write(parent, '.gitattributes', 'parent.txt filter=marker diff=marker\n');
    write(parent, 'parent.txt', 'parent base\n');
    fixtureGit(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--quiet', '--', source, 'child']);
    const child = path.join(parent, 'child');
    config(child, 'core.autocrlf', 'false');
    fixtureGit(child, ['checkout', '--quiet', '--detach', childBase]);
    fixtureGit(parent, ['add', '--all']);
    const base = commit(parent, 'Record initial gitlink');
    fixtureGit(child, ['checkout', '--quiet', '--detach', childHead]);
    write(parent, 'parent.txt', 'parent second\n');
    fixtureGit(parent, ['add', '--all']);
    const head = commit(parent, 'Record updated gitlink');

    const counters = [activateCanaries(tree, parent, 'parent.txt', 'parent'),
      activateCanaries(tree, child, 'child.txt', 'child')];
    config(parent, 'status.submoduleSummary', 'true');
    config(parent, 'diff.submodule', 'diff');

    function checked(operation, operands) {
      const result = evidence(parent, operation, operands);
      assert.equal(result.ok, true, JSON.stringify(result));
      for (const counter of counters) assert.equal(fs.statSync(counter).size, 0, `${operation}: ${counter}`);
      assert.doesNotMatch(result.output, /child\.txt|child uncommitted|child base|child second/);
      return result.output;
    }

    assert.equal(checked('status'), ' M parent.txt\0');
    assert.equal(checked('diff-head'), patch('parent.txt', 'parent second',
      'parent uncommitted content with a different size'));
    for (const output of [checked('diff-base', { base }), checked('show', { commit: head })]) {
      assert.match(output, /^diff --git a\/child b\/child$/m);
      assert.ok(output.includes(`-Subproject commit ${childBase}\n+Subproject commit ${childHead}\n`));
      assert.ok(output.includes(patch('parent.txt', 'parent base', 'parent second')));
    }
    assert.equal(checked('log', { count: 1 }), `${head} Record updated gitlink\n`);

    fixtureGit(child, ['update-ref', '--no-deref', 'HEAD', childBase]);
    assert.equal(checked('status'), ' M child\0 M parent.txt\0');
    assert.ok(checked('diff-head').includes(`-Subproject commit ${childHead}\n+Subproject commit ${childBase}\n`));
  }));

function withGitSpawn(t, impl, work) {
  const spawn = t.mock.method(childProcess, 'spawnSync', impl);
  syncBuiltinESMExports();
  try {
    work(spawn.mock);
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
}

test('invalid operands and denied scopes are rejected before any Git process', (t) => {
  withGitSpawn(t, () => assert.fail('Unexpected Git spawn'), (mock) => {
    const repo = process.cwd();
    const invalidValues = ['', '-x', 'with space', 'line\nfeed', 'control\u007f', 'a..b', 'HEAD^', 'HEAD~',
      'HEAD:path', 'HEAD@{1}', '/absolute', 'C:\\absolute', '\\\\server\\share'];
    for (const value of invalidValues) {
      assert.deepEqual(evidence(repo, 'diff-base', { base: value }), unavailable('diff-base', 'bad-operand'), value);
      assert.deepEqual(evidence(repo, 'show', { commit: value }), unavailable('show', 'bad-operand'), value);
      assert.deepEqual(evidence(repo, 'status', { paths: [value] }), unavailable('status', 'bad-operand'), value);
    }
    const invalidRequests = [
      ['status', { repo: 'other' }], ['status', { paths: 'scope' }], ['status', { paths: ['./scope'] }],
      ['status', { paths: ['scope//file'] }], ['status', null], ['diff-head', { base: 'HEAD' }],
      ['diff-base', {}], ['diff-base', { base: 1 }], ['show', {}], ['show', { commit: 'HEAD', extra: 1 }],
      ['log', {}], ['log', { count: '1' }], ['log', { count: 0 }], ['log', { count: 101 }], ['log', { count: 1.5 }],
    ];
    for (const [operation, operands] of invalidRequests) {
      assert.deepEqual(evidence(repo, operation, operands), unavailable(operation, 'bad-operand'));
    }
    assert.deepEqual(evidence(repo, 'blame'), unavailable('blame', 'unknown-operation'));
    for (const [operation, operands] of Object.entries(OPERATIONS)) {
      assert.deepEqual(evidence(repo, operation, operands, { kind: 'listed', list: [] }),
        unavailable(operation, 'no-paths'));
      assert.deepEqual(evidence(repo, operation, { ...operands, paths: ['scope-other/private.txt'] }, SCOPE),
        unavailable(operation, 'path-outside-scope'));
      assert.deepEqual(evidence(repo, operation, { ...operands, paths: [] }), unavailable(operation, 'no-paths'));
    }
    assert.deepEqual(evidence(repo, 'status', {}, WHOLE, { timeoutMs: 0 }), unavailable('status', 'bad-operand'));
    assert.deepEqual(evidence(repo, 'status', {}, WHOLE, { maxBytes: 0 }), unavailable('status', 'bad-operand'));
    assert.equal(mock.callCount(), 0);
  });
});

test('unknown revisions and non-commit objects are refused', () =>
  withTempTree('git-evidence-unknown-', (repo) => {
    init(repo);
    write(repo, 'scope/file.txt', 'fixture\n');
    fixtureGit(repo, ['add', '--all']);
    commit(repo, 'Initialize revision fixture');
    assert.deepEqual(evidence(repo, 'diff-base', { base: 'unknown-branch' }), unavailable('diff-base', 'unknown-commit'));
    const blob = fixtureGit(repo, ['rev-parse', 'HEAD:scope/file.txt']);
    assert.deepEqual(evidence(repo, 'show', { commit: blob }), unavailable('show', 'unknown-commit'));
  }));

test('output at the byte limit succeeds and an over-limit result is unavailable', () =>
  withTempTree('git-evidence-limit-', (repo) => {
    init(repo);
    config(repo, 'core.excludesFile', path.join(repo, 'fixture-excludes'));
    write(repo, 'café.txt', 'new\n');
    const output = '?? café.txt\0';
    const bytes = Buffer.byteLength(output);
    assertOutput(evidence(repo, 'status', {}, WHOLE, { maxBytes: bytes }), 'status', output);
    assert.deepEqual(evidence(repo, 'status', {}, WHOLE, { maxBytes: bytes - 1 }), unavailable('status', 'output-limit'));
  }));

test('timed-out filter discovery or evidence produces timeout and discards partial output', (t) => {
  const configResult = { status: 1, stdout: Buffer.alloc(0) };
  const partial = { status: null, error: { code: 'ETIMEDOUT' }, stdout: Buffer.from('partial') };
  for (const results of [[partial], [configResult, partial]]) {
    let index = 0;
    withGitSpawn(t, () => results[index++], (mock) => {
      assert.deepEqual(evidence(process.cwd(), 'status', {}, WHOLE, { timeoutMs: 2_000 }),
        unavailable('status', 'timeout'));
      assert.equal(mock.callCount(), results.length);
    });
  }
});

test('resolved full IDs reach the content command and failed commands discard their output', (t) => {
  const fullId = 'a'.repeat(64);
  const results = [
    { status: 0, stdout: `${fullId}\n` }, { status: 1, stdout: Buffer.alloc(0) },
    { status: 128, stdout: Buffer.from('partial') },
  ];
  let index = 0;
  withGitSpawn(t, () => results[index++], (mock) => {
    assert.deepEqual(evidence(process.cwd(), 'show', { commit: 'review' }), unavailable('show', 'git-failed'));
    assert.equal(mock.callCount(), 3);
    const [resolve, , show] = mock.calls.map((call) => call.arguments[1]);
    assert.deepEqual(resolve.slice(-4), ['rev-parse', '--verify', '--end-of-options', 'review^{commit}']);
    assert.ok(show.includes(fullId));
    assert.ok(!show.includes('review'));
  });
});
