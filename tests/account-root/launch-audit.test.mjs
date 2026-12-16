/** Checks the D47 preflight and its migration counts using source text without starting fixtures. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditTestLaunches } from '../../scripts/account-root-guard/launch-audit.mjs';
import { LAUNCH_EXEMPTIONS, PENDING_LAUNCHES } from '../../scripts/account-root-guard/pending-launches.mjs';
import { withTempTree } from '../temp-tree.mjs';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));
const file = 'tests/group/case.mjs';
const spawnImport = "import { spawn } from 'node:child_process';";
const helperImport = "import { isolatedNodeArgs } from '../account-root/launch.mjs';";
const entry = "const ENTRY = '../lib/run-codex.mjs';";
const direct = 'spawn(process.execPath, [ENTRY]);';

async function fixture(lines, { pending = {}, exemptions = [], extra = {} } = {}) {
  return withTempTree('launch-audit-', (root) => {
    for (const [relative, content] of Object.entries({ [file]: lines, ...extra })) {
      const location = path.join(root, relative);
      fs.mkdirSync(path.dirname(location), { recursive: true });
      fs.writeFileSync(location, content.join('\n'), 'utf8');
    }
    return auditTestLaunches({ repositoryRoot: root, pending, exemptions });
  });
}

const rejected = {
  'direct launch': [[spawnImport, entry, direct], 3],
  'aliased import': [["import { execFile as launch } from 'child_process';", entry, 'launch(process.execPath, [ENTRY]);'], 3],
  'assigned alias': [[spawnImport, entry, 'const launch = spawn;', 'launch(process.execPath, [ENTRY]);'], 4],
  'assignment after declaration': [[spawnImport, entry, 'let launch;', 'launch = spawn;', 'launch(process.execPath, [ENTRY]);'], 5],
  'namespace member alias': [["import * as child from 'node:child_process';", entry, 'const launch = child.execFileSync;', 'launch(process.execPath, [ENTRY]);'], 4],
  'inline eval imports the launcher': [[spawnImport, 'spawn(process.execPath, [\'-e\', `import("../runner/launcher.mjs")`]);'], 2],
  'package dispatcher with split path': [[spawnImport, "const BIN = path.join(root, 'bin', 'llm-bridge.mjs');", 'spawn(process.execPath, [BIN]);'], 3],
  'entry imported from another test module': [[spawnImport, "import { LAUNCHER as START } from './entry.mjs';", 'spawn(process.execPath, [START]);'], 3, {
    'tests/group/entry.mjs': ["export const LAUNCHER = new URL('../runner/launcher.mjs', import.meta.url).href;"],
  }],
  'entry through an aliased re-export': [[spawnImport, "import { START } from './forward.mjs';", 'spawn(process.execPath, [START]);'], 3, {
    'tests/group/entry.mjs': ["const WORKER = '../runner/worker.mjs';", 'export { WORKER };'],
    'tests/group/forward.mjs': ["export { WORKER as START } from './entry.mjs';"],
  }],
  'fork supplies Node implicitly': [["import { fork } from 'node:child_process';", entry, 'fork(ENTRY);'], 3],
  'fork script arguments cannot preload Node': [["import { fork } from 'node:child_process';", helperImport, entry, 'fork(ENTRY, isolatedNodeArgs(profile, []));'], 4],
  'constant from a sibling block is not isolation': [[spawnImport, helperImport, entry,
    '{ const args = isolatedNodeArgs(profile, [ENTRY]); spawn(process.execPath, args); }',
    '{ const args = [ENTRY]; spawn(process.execPath, args); }'], 5],
  'function parameter shadows an isolated constant': [[spawnImport, helperImport, entry,
    'const args = isolatedNodeArgs(profile, [ENTRY]);', 'function run(args) { spawn(process.execPath, args); }'], 5],
  'slicing helper output can drop the preload': [[spawnImport, helperImport, entry,
    'spawn(process.execPath, isolatedNodeArgs(profile, [ENTRY]).slice(2));'], 4],
  'chaining onto a helper constant on the next line can drop the preload': [[spawnImport, helperImport, entry,
    'const args = isolatedNodeArgs(profile, [ENTRY])', '  .slice(2);', 'spawn(process.execPath, args);'], 6],
};

for (const [name, [lines, line, extra]] of Object.entries(rejected)) {
  test(`D47 rejects ${name}`, async () => {
    const result = await fixture(lines, { extra });
    const site = { file, line, reason: 'unisolated' };
    assert.deepEqual(result, { violations: [site], unisolated: [site] });
  });
}

const accepted = {
  'helper inline': [spawnImport, helperImport, entry, 'spawn(process.execPath, isolatedNodeArgs(profile, [ENTRY]));'],
  'helper through a constant': [spawnImport, helperImport, entry,
    'const args =', '  isolatedNodeArgs(profile, [ENTRY]);', 'spawn(process.execPath, args);'],
  'helper through a second declarator': [spawnImport, helperImport, entry,
    'const profile = makeAccountProfile(), args = isolatedNodeArgs(profile, [ENTRY]);', 'spawn(process.execPath, args);'],
  'fork preload via execArgv': ["import { fork } from 'node:child_process';", helperImport, entry,
    'fork(ENTRY, [], { execArgv: isolatedNodeArgs(profile, []), stdio: "ignore" });'],
  'git in a file naming an entry point': [spawnImport, entry, "spawn('git', ['status']);"],
  'Node without any package entry point': [spawnImport, "spawn(process.execPath, ['-e', 'console.log(42)']);"],
  'a call or entry point only in comments': [spawnImport, '// spawn(process.execPath, ["../run-codex.mjs"]);',
    '/* const ENTRY = "../runner/launcher.mjs"; */', "spawn(process.execPath, ['local-helper.mjs']);"],
  'a call only in a fixture string': [spawnImport, entry, 'const example = "spawn(process.execPath, [ENTRY]);";'],
};

for (const [name, lines] of Object.entries(accepted)) {
  test(`D47 accepts ${name}`, async () => {
    assert.deepEqual(await fixture(lines), { violations: [], unisolated: [] });
  });
}

test('unknown commands in an entry-point file are unclassified and count toward pending', async () => {
  const lines = [spawnImport, entry, 'const command = process.execPath;', 'spawn(command, [ENTRY]);'];
  const site = { file, line: 4, reason: 'unclassified' };
  assert.deepEqual(await fixture(lines), { violations: [site], unisolated: [site] });
  assert.deepEqual(await fixture(lines, { pending: { [file]: 1 } }), { violations: [], unisolated: [site] });
});

test('pending counts reject additional calls, removed calls, and missing files', async () => {
  const lines = [spawnImport, entry, direct];
  const low = await fixture([...lines, direct], { pending: { [file]: 1 } });
  assert.deepEqual(low.violations, [{ file, line: 4, reason: 'unisolated' }]);

  const high = await fixture(lines, { pending: { [file]: 2 } });
  assert.match(high.violations[0].reason, /stale pending entry \(1 of 2 sites remain\)/);
  assert.equal(high.violations[0].file, file);

  const fixed = await fixture([spawnImport, helperImport, entry,
    'spawn(process.execPath, isolatedNodeArgs(profile, [ENTRY]));'], { pending: { [file]: 1 } });
  assert.match(fixed.violations[0].reason, /stale pending entry \(0 of 1 sites remain\)/);

  const missing = 'tests/group/missing.mjs';
  const deleted = await fixture(lines, { pending: { [file]: 1, [missing]: 1 } });
  assert.deepEqual(deleted.violations, [{ file: missing, line: 1, reason: 'stale pending entry (0 of 1 sites remain)' }]);
});

test('an exemption covers only its exact call and exact count', async () => {
  const call = "spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])";
  const options = { exemptions: [{ file, call, count: 1, reason: 'Timer-only process' }] };
  assert.deepEqual((await fixture([spawnImport, entry, `${call};`], options)).violations, []);
  const changed = await fixture([spawnImport, entry, direct], options);
  assert.match(changed.violations[0].reason, /stale exemption entry/);
  assert.deepEqual(changed.violations[1], { file, line: 3, reason: 'unisolated' });
  const added = await fixture([spawnImport, entry, `${call};`, direct], options);
  assert.deepEqual(added.violations, [{ file, line: 4, reason: 'unisolated' }]);
});

test('the real inventory passes and each pending entry covers its observed calls', () => {
  const options = { repositoryRoot, exemptions: LAUNCH_EXEMPTIONS };
  assert.deepEqual(auditTestLaunches({ ...options, pending: PENDING_LAUNCHES }).violations, []);
  const withoutPending = auditTestLaunches({ ...options, pending: {} });
  const counts = Object.fromEntries([...Map.groupBy(withoutPending.violations, (site) => site.file)]
    .map(([name, sites]) => [name, sites.length]));
  assert.deepEqual(counts, PENDING_LAUNCHES);

  // The pending list is empty once every launch is migrated (OW-134 i4), so the live probe drops an exemption.
  for (const dropped of LAUNCH_EXEMPTIONS) {
    const exemptions = LAUNCH_EXEMPTIONS.filter((entry) => entry !== dropped);
    const result = auditTestLaunches({ repositoryRoot, exemptions, pending: PENDING_LAUNCHES });
    assert.deepEqual(result.violations.map((site) => site.file), Array(dropped.count).fill(dropped.file));
  }
});
