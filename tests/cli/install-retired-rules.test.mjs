/** Verifies OW-117 retirement through the install and update entry points. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { resolveHost } from '../../cli/hosts.mjs';
import { installRecordPath } from '../../cli/install-record.mjs';
import { install } from '../../cli/install.mjs';
import { readRulesRegistry, removeRulesOwner } from '../../cli/rules-owners.mjs';
import { PERMISSION_RULES, RETIRED_PERMISSION_RULES } from '../../cli/settings-declarations.mjs';
import { update } from '../../cli/update.mjs';
import { fixture } from './host-fixture.mjs';
import { installOutdated } from './update-fixtures.mjs';

const retiredPairs = RETIRED_PERMISSION_RULES.entries;
const movedAllow = 'Bash(node bin/llm-bridge.mjs)';
const activeGrant = PERMISSION_RULES.allow[0];
const unchangedDate = new Date('2020-01-02T03:04:05.000Z');

async function seedRetirement(host) {
  const settings = JSON.parse(await fs.readFile(host.settingsPath, 'utf8').catch((err) => {
    if (err.code === 'ENOENT') return '{}';
    throw err;
  }));
  settings.custom = { label: 'réglage', enabled: true };
  settings.permissions ??= {};
  for (const list of ['allow', 'deny', 'ask']) settings.permissions[list] ??= [];
  settings.permissions.allow = settings.permissions.allow.filter((rule) => rule !== activeGrant);
  settings.permissions.allow.push('Bash(git status)');
  settings.permissions.ask.push(movedAllow);
  const expected = structuredClone(settings);

  for (const { list, rule } of retiredPairs) settings.permissions[list].push(rule);
  settings.permissions.allow.push(movedAllow);
  const raw = JSON.stringify(settings);
  await fs.mkdir(host.root, { recursive: true });
  await fs.writeFile(host.settingsPath, raw, 'utf8');
  return { expected, raw };
}

function assertRetirementOutput(result, verb, exitCode) {
  assert.equal(result.exitCode, exitCode, result.output);
  const lines = result.output.split('\n').filter((line) => /^(Would retire|Retired) /.test(line));
  assert.equal(lines.length, 12);
  assert.deepEqual(lines, retiredPairs.map(({ list, rule }) => {
    const count = list === 'allow' && rule === movedAllow ? 2 : 1;
    return `${verb} ${rule} from ${list} (${count}).`;
  }));
}

async function fileTimes(root) {
  const entries = await fs.readdir(root, { withFileTypes: true, recursive: true });
  return new Map(await Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) => {
    const filename = path.resolve(entry.parentPath, entry.name);
    return [filename, (await fs.stat(filename)).mtimeMs];
  })));
}

for (const [command, current] of [[install, /nothing to do/], [update, /is up to date/]]) {
  test(`${command.name} retires only the selected current scope and preserves removed grants`, async (t) => {
    const { root, host: base } = await fixture(t);
    const roots = {
      cwd: path.join(root, 'project'),
      homedir: path.join(root, 'user'),
      codexHome: path.dirname(base.codexRulesDir),
      brandRoot: base.brandRoot,
    };
    const user = resolveHost({ ...roots, scope: 'user' });
    const project = resolveHost({ ...roots, scope: 'project' });
    assert.equal((await install({ host: user })).exitCode, 0);
    assert.equal((await install({ host: project })).exitCode, 0);
    const seeded = new Map([[user, await seedRetirement(user)], [project, await seedRetirement(project)]]);

    for (const host of [project, user]) {
      const { expected, raw } = seeded.get(host);
      for (const filename of (await fileTimes(root)).keys()) {
        await fs.utimes(filename, unchangedDate, unchangedDate);
      }
      let before = await fileTimes(root);
      const preview = await command({ host, dryRun: true });
      assertRetirementOutput(preview, 'Would retire', 0);
      assert.match(preview.output, current);
      assert.equal(await fs.readFile(host.settingsPath, 'utf8'), raw);
      assert.deepEqual(await fileTimes(root), before);

      if (host === project) {
        // OW-117 Pre-mortem 1: a retry must inspect the target again after an interrupted write.
        const rename = fs.rename;
        const interrupted = t.mock.method(fs, 'rename', (source, target) => {
          if (target === host.settingsPath) throw new Error('interrupted settings replacement');
          return rename(source, target);
        });
        try {
          await assert.rejects(command({ host }), /interrupted settings replacement/);
        } finally {
          interrupted.mock.restore();
        }
        assert.equal(await fs.readFile(host.settingsPath, 'utf8'), raw);
        before = await fileTimes(root);
      }

      const migrated = await command({ host });
      assertRetirementOutput(migrated, 'Retired', 0);
      assert.match(migrated.output, current);
      const cleaned = await fs.readFile(host.settingsPath, 'utf8');
      assert.deepEqual(JSON.parse(cleaned), expected);

      const after = await fileTimes(root);
      const added = [...after.keys()].filter((filename) => !before.has(filename));
      assert.equal(added.length, 1);
      assert.ok(added[0].startsWith(`${host.settingsPath}.llm-bridge-backup-`));
      assert.equal(await fs.readFile(added[0], 'utf8'), raw);
      const otherFiles = new Map(after);
      otherFiles.delete(added[0]);
      otherFiles.set(host.settingsPath, before.get(host.settingsPath));
      assert.deepEqual(otherFiles, before);

      const repeated = await command({ host });
      assert.equal(repeated.exitCode, 0);
      assert.match(repeated.output, current);
      assert.doesNotMatch(repeated.output, /^(Would retire|Retired) /m);
      assert.equal(await fs.readFile(host.settingsPath, 'utf8'), cleaned);
      assert.deepEqual(await fileTimes(root), after);
    }
  });

  test(`${command.name} registers the rules owner and keeps the owner-sync result during retirement`, async (t) => {
    const { root, host } = await fixture(t);
    const other = resolveHost({
      host: path.join(root, 'other'),
      codexHome: path.dirname(host.codexRulesDir),
      brandRoot: host.brandRoot,
    });
    assert.equal((await install({ host })).exitCode, 0);
    assert.equal((await install({ host: other })).exitCode, 0);
    // An unreadable second owner gives the current branch a visible sync result and a failure exit.
    await fs.writeFile(other.settingsPath, '{', 'utf8');
    const { expected, raw } = await seedRetirement(host);
    await fs.writeFile(host.settingsPath, JSON.stringify(expected), 'utf8');
    const baseline = await command({ host });
    assert.equal(baseline.exitCode, 1, baseline.output);
    assert.match(baseline.output, current);
    assert.ok(baseline.output.includes(`Left ${other.root} behind:`));
    if (command === install) assert.match(baseline.output, /permission rules are in place/);

    await removeRulesOwner(host, { removeRecord: true });
    const record = installRecordPath(host);
    assert.ok(!(await readRulesRegistry(host))?.records.includes(record));
    await fs.writeFile(host.settingsPath, raw, 'utf8');
    const migrated = await command({ host });
    assertRetirementOutput(migrated, 'Retired', baseline.exitCode);
    const usualOutput = migrated.output.split('\n').filter((line) => !line.startsWith('Retired ')).join('\n');
    assert.equal(usualOutput, baseline.output);
    assert.ok((await readRulesRegistry(host))?.records.includes(record));
  });
}

for (const [command, prepare] of [[install, fixture], [update, installOutdated]]) {
  test(`${command.name} previews and reports retirement when package files also need work`, async (t) => {
    const { host, root } = await prepare(t);
    const { raw } = await seedRetirement(host);
    const before = await fileTimes(root);
    assertRetirementOutput(await command({ host, dryRun: true }), 'Would retire', 0);
    assert.equal(await fs.readFile(host.settingsPath, 'utf8'), raw);
    assert.deepEqual(await fileTimes(root), before);

    // OW-117 requires the relative grant to be gone before the active set is granted.
    const rename = fs.rename;
    const settingsWrites = [];
    t.mock.method(fs, 'rename', async (source, target) => {
      if (target === host.settingsPath) {
        settingsWrites.push(JSON.parse(await fs.readFile(source, 'utf8')));
      }
      return rename(source, target);
    });
    assertRetirementOutput(await command({ host }), 'Retired', 0);
    const firstGrant = settingsWrites.findIndex(({ permissions }) => permissions.allow.includes(activeGrant));
    assert.ok(firstGrant > 0);
    for (const settings of settingsWrites.slice(firstGrant - 1)) {
      for (const { list, rule } of retiredPairs) assert.ok(!settings.permissions[list].includes(rule));
      assert.ok(settings.permissions.ask.includes(movedAllow));
    }
  });
}
