import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';
import { resolveIgnoredScope } from '../../src/home/lib/runner/scope-ignored.mjs';

function folder(t) {
  const root = makeTempTree('scope-ignored-');
  t.after(() => removeTempTree(root));
  return root;
}

function git(root, ...args) {
  // raw argv: Git only operates on the temporary fixture.
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
}

function repository(t) {
  const root = folder(t);
  git(root, 'init');
  return root;
}

function write(root, name, content = 'fixture\n') {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

test('one glob resolves every ignored sibling of a tracked match in sorted order', (t) => {
  const root = repository(t);
  write(root, 'build/a-tracked.txt');
  git(root, 'add', '--', 'build/a-tracked.txt');
  write(root, '.gitignore', 'build/*.txt\n!build/b-unignored.txt\n');
  write(root, 'build/z-ignored.txt');
  write(root, 'build/c-ignored.txt');
  write(root, 'build/b-unignored.txt');

  assert.deepEqual(resolveIgnoredScope(root, ['build/*.txt']), ['build/c-ignored.txt', 'build/z-ignored.txt']);
});

test('an ignored literal is resolved directly and unnamed ignored files stay out', (t) => {
  const root = repository(t);
  write(root, '.gitignore', 'build/\n');
  write(root, 'build/НАСТРОЙКИ.txt');
  write(root, 'build/unnamed.txt');

  assert.deepEqual(resolveIgnoredScope(root, ['./build/НАСТРОЙКИ.txt', 'build/missing.txt'], {
    readDirectory() {
      assert.fail('literal resolution must not list directories');
    },
  }), ['build/НАСТРОЙКИ.txt']);
});

test('a fixed-prefix glob does not visit an unrelated ignored tree', (t) => {
  const root = repository(t);
  write(root, '.gitignore', 'build/\nbulk/\n');
  write(root, 'build/nested/result.txt');
  for (let index = 0; index < 100; index += 1) write(root, `bulk/deep/result-${index}.txt`);
  const visited = [];

  const ignored = resolveIgnoredScope(root, ['build/**/*.txt'], {
    readDirectory(directory, options) {
      visited.push(path.relative(root, directory).split(path.sep).join('/'));
      return fs.readdirSync(directory, options);
    },
  });

  assert.deepEqual(ignored, ['build/nested/result.txt']);
  assert.deepEqual(visited, ['', 'build', 'build/nested']);
});

test('ignored matches exclude Git internals, service directories and in-repository run folders', (t) => {
  const root = repository(t);
  const previousRunsRoot = process.env.LLM_BRIDGE_RUNS_ROOT;
  const runsFolder = process.platform === 'win32' ? 'RUNS' : 'runs';
  process.env.LLM_BRIDGE_RUNS_ROOT = path.join(root, 'artifacts', runsFolder);
  t.after(() => {
    if (previousRunsRoot === undefined) delete process.env.LLM_BRIDGE_RUNS_ROOT;
    else process.env.LLM_BRIDGE_RUNS_ROOT = previousRunsRoot;
  });
  write(root, '.gitignore', '*.txt\n');
  const excluded = ['.git/internal.txt', '.codex/service.txt', 'artifacts/runs/runner.txt'];
  for (const name of excluded) write(root, name);
  write(root, 'artifacts/keep.txt');

  const ignored = resolveIgnoredScope(root, ['**/*.txt', ...excluded], {
    readDirectory(directory, options) {
      assert.ok(!excluded.some((name) => path.dirname(path.join(root, name)) === directory), directory);
      return fs.readdirSync(directory, options);
    },
  });
  assert.deepEqual(ignored, ['artifacts/keep.txt']);
});

test('a folder outside Git resolves no ignored files', (t) => {
  const root = folder(t);
  write(root, '.gitignore', '*.txt\n');
  write(root, 'file.txt');
  assert.deepEqual(resolveIgnoredScope(root, ['*.txt']), []);
});
