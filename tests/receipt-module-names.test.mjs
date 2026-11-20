/** OW-098 D7 keeps "receipt" out of production module names other than the run call-line owner. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const PRODUCTION_DIRS = ['src', 'cli', 'bin', 'scripts'];
const OWNER = 'src/home/lib/run-receipts.mjs';
const RULE = `Only ${OWNER} may carry "receipt" in a module name: the word means the llm-bridge run call lines (OW-098 D7).`;

function* repositoryFiles(dir) {
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory() && entry.name !== 'node_modules') yield* repositoryFiles(path);
    else if (entry.isFile()) yield path;
  }
}

function assertReceiptModuleNames(paths) {
  const violations = paths.filter((path) => {
    const parts = path.split('/');
    const name = parts.pop();
    return path !== OWNER
      && PRODUCTION_DIRS.includes(parts[0])
      && !parts.includes('node_modules')
      && /receipt/i.test(name)
      && /\.(mjs|js|cjs)$/.test(name);
  });
  if (violations.length > 0) assert.fail([RULE, ...violations.sort()].join('\n'));
}

for (const path of [
  'src/home/lib/runner/stdout-receipts.mjs',
  'cli/Receipt-view.mjs',
  'scripts/x/receipts.cjs',
  'bin/receipt-view.js',
]) {
  test(`rejects ${path} and names it in the error`, () => {
    assert.throws(() => assertReceiptModuleNames([OWNER, path]), {
      message: `${RULE}\n${path}`,
    });
  });
}

test('allows the owner and ignores paths outside the module-name rule', () => {
  assertReceiptModuleNames([
    OWNER,
    'tests/receipt-module-names.test.mjs',
    'src/receipts.md',
    'src/receipts/index.mjs',
    'scripts/x/node_modules/receipts/index.mjs',
    'scripts/x/node_modules/receipts.cjs',
  ]);
});

test('only the call-line owner carries receipt in a production module name', () => {
  const paths = PRODUCTION_DIRS.flatMap((dir) => [...repositoryFiles(dir)]);
  assert.ok(paths.includes(OWNER), `Missing receipt module owner: ${OWNER}`);
  assertReceiptModuleNames(paths);
});
