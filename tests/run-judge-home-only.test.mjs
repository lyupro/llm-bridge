/** OW-098 D4 keeps run-row and retention decisions in the installed home and prevents new package liveness importers, and D6 keeps the run receipts owner in the installed home. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const homeOnly = new Map([
  ['src/home/lib/meta/run-rows.mjs', 'cli/home-run-rows.mjs'],
  ['src/home/lib/retention.mjs', 'cli/home-retention.mjs'],
]);
const runReceiptsOwner = 'src/home/lib/run-receipts.mjs';
const recordedStatusesOwner = 'src/home/lib/runner/recorded-statuses.mjs';
const livenessModules = new Set([
  'src/home/hooks/live-runs.mjs',
  'src/home/lib/meta/run-liveness.mjs',
]);
const noLiveness = new Set(['cli/runs-inventory.mjs', 'cli/prune-plan.mjs', 'cli/prune.mjs']);
const pendingMigration = 'Package copy of the liveness judge, moves to the installed home in a separate register item after OW-098.';
const allowedLiveness = new Map([
  ['cli/projects.mjs', 'The "N runs working" line.'],
  ['cli/doctor-runs.mjs', pendingMigration],
  ['cli/purge-live-runs.mjs', pendingMigration],
  ['cli/runs-move.mjs', pendingMigration],
  ['cli/stop.mjs', pendingMigration],
  ['cli/unlock.mjs', pendingMigration],
  ['cli/link-segments.mjs', 'Imports only normalizePath.'],
]);

function readSources(directory) {
  return fs.readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const file = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return readSources(file);
    if (entry.isFile() && file.endsWith('.mjs')) return [[file, fs.readFileSync(path.join(root, file), 'utf8')]];
    return [];
  });
}

function violations(files, allowList) {
  const child = spawnSync(process.execPath,
    ['--experimental-vm-modules', '--no-warnings', path.join(root, 'tests/module-requests.mjs')], {
      windowsHide: true,
      encoding: 'utf8',
      input: JSON.stringify({ root, files: [], sources: Object.fromEntries(files) }),
    });
  assert.ifError(child.error);
  assert.equal(child.status, 0, `Module parser failed: ${child.stderr || child.signal}`);

  const errors = [];
  const livenessImporters = new Set();
  const { probes, dynamicProbes } = JSON.parse(child.stdout);
  for (const [file, requests] of Object.entries(probes)) {
    for (const specifier of [...requests, ...dynamicProbes[file]]) {
      if (!/^(?:\.{1,2}\/|\/|file:)/i.test(specifier)) continue;
      const url = new URL(specifier, pathToFileURL(path.join(root, file)));
      const target = path.relative(root, fileURLToPath(url)).split(path.sep).join('/');
      const loader = homeOnly.get(target);
      if (loader) errors.push(`${file} imports ${target}. Load it from the installed home through ${loader} (OW-098 D4).`);
      if (target === runReceiptsOwner) {
        errors.push(`${file} imports ${target}. Package code never loads the run receipts owner; it runs only in the installed home (OW-098 D6).`);
      }
      if (target === recordedStatusesOwner) {
        errors.push(`${file} imports ${target}. The recorded statuses owner belongs in the installed home (OW-098 D9).`);
      }
      if (!livenessModules.has(target)) continue;
      livenessImporters.add(file);
      if (noLiveness.has(file)) {
        errors.push(`${file} must never import ${target} (OW-098 D4).`);
      } else if (!allowList.has(file)) {
        errors.push(`${file} is a new package liveness importer of ${target} (OW-098 D4).`);
      }
    }
  }
  for (const file of allowList.keys()) {
    if (!livenessImporters.has(file)) errors.push(`${file} no longer imports package liveness. Delete its allow-list entry.`);
  }
  return errors;
}

test('package commands keep home-only decisions in the installed home', () => {
  const errors = violations([...readSources('cli'), ...readSources('bin')], allowedLiveness);
  assert.deepEqual(errors, [], errors.join('\n'));
});

test('the guard catches planted imports and enforces a shrinking liveness allow-list', () => {
  const planted = [
    ['cli/x.mjs', "import { runRows } from '../src/home/lib/meta/run-rows.mjs';"],
    ['cli/dynamic.mjs', "import('../src/home/lib/retention.mjs');"],
    ['cli/prune.mjs', "import { runLiveness } from '../src/home/lib/meta/run-liveness.mjs';"],
    ['bin/nested/new.mjs', "export * from '../../src/home/hooks/live-runs.mjs';"],
    ['cli/lookalikes.mjs', `
      // import('../src/home/lib/retention.mjs');
      const text = "import('../src/home/lib/retention.mjs')";
      const pattern = /import('..\\/src\\/home\\/lib\\/retention.mjs')/;
      obj.import('../src/home/lib/retention.mjs');
      import('../src/home/lib/' + 'retention.mjs');
    `],
    ['cli/receipts.mjs', "import '../src/home/lib/run-receipts.mjs';"],
    ['bin/receipts.mjs', "import('../src/home/lib/run-receipts.mjs');"],
    ['cli/nested/receipts.mjs', "export * from '../../src/home/lib/run-receipts.mjs';"],
    ['cli/receipt-lookalikes.mjs', `
      // import('../src/home/lib/run-receipts.mjs');
      const text = "import('../src/home/lib/run-receipts.mjs')";
      const pattern = /import('..\\/src\\/home\\/lib\\/run-receipts.mjs')/;
      import('../src/home/lib/' + 'run-receipts.mjs');
      import '../src/home/lib/runner/stdout-receipts.mjs';
    `],
    ['cli/statuses.mjs', "import '../src/home/lib/runner/recorded-statuses.mjs';"],
    ['bin/statuses.mjs', "import('../src/home/lib/runner/recorded-statuses.mjs');"],
    ['cli/nested/statuses.mjs', "export * from '../../src/home/lib/runner/recorded-statuses.mjs';"],
  ];
  assert.deepEqual(violations(planted, new Map([
    ['cli/prune.mjs', 'Planted entry to test the unconditional prohibition.'],
    ['cli/stale.mjs', 'Planted entry to test removal.'],
  ])), [
    'cli/x.mjs imports src/home/lib/meta/run-rows.mjs. Load it from the installed home through cli/home-run-rows.mjs (OW-098 D4).',
    'cli/dynamic.mjs imports src/home/lib/retention.mjs. Load it from the installed home through cli/home-retention.mjs (OW-098 D4).',
    'cli/prune.mjs must never import src/home/lib/meta/run-liveness.mjs (OW-098 D4).',
    'bin/nested/new.mjs is a new package liveness importer of src/home/hooks/live-runs.mjs (OW-098 D4).',
    'cli/receipts.mjs imports src/home/lib/run-receipts.mjs. Package code never loads the run receipts owner; it runs only in the installed home (OW-098 D6).',
    'bin/receipts.mjs imports src/home/lib/run-receipts.mjs. Package code never loads the run receipts owner; it runs only in the installed home (OW-098 D6).',
    'cli/nested/receipts.mjs imports src/home/lib/run-receipts.mjs. Package code never loads the run receipts owner; it runs only in the installed home (OW-098 D6).',
    'cli/statuses.mjs imports src/home/lib/runner/recorded-statuses.mjs. The recorded statuses owner belongs in the installed home (OW-098 D9).',
    'bin/statuses.mjs imports src/home/lib/runner/recorded-statuses.mjs. The recorded statuses owner belongs in the installed home (OW-098 D9).',
    'cli/nested/statuses.mjs imports src/home/lib/runner/recorded-statuses.mjs. The recorded statuses owner belongs in the installed home (OW-098 D9).',
    'cli/stale.mjs no longer imports package liveness. Delete its allow-list entry.',
  ]);
});
