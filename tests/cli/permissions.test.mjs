/** Verifies permission rule generation, exact merging, removal, and uninstall cleanup. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';
import { resolveHost } from '../../cli/hosts.mjs';
import { permissions, retirePermissionRules } from '../../cli/permissions.mjs';
import { PERMISSION_RULES, RETIRED_PERMISSION_RULES } from '../../cli/settings-declarations.mjs';
import { uninstall } from '../../cli/uninstall.mjs';
import { permissionsCheck } from '../../cli/doctor-installation.mjs';

async function fixture(t) {
  const root = makeTempTree('bridge-permissions-');
  t.after(() => removeTempTree(root));
  const host = resolveHost({
    host: path.join(root, 'host'),
    codexHome: path.join(root, 'codex-home'),
    brandRoot: path.join(root, 'brand'),
  });
  await fs.mkdir(host.root, { recursive: true });
  return { root, host };
}

async function readSettings(host) {
  return JSON.parse(await fs.readFile(host.settingsPath, 'utf8'));
}

async function writeSettings(host, settings) {
  await fs.writeFile(host.settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
}

function ownEntries(list, rules) {
  return list.filter((entry) => rules.includes(entry));
}

const ALL_PERMISSION_RULES = Object.values(PERMISSION_RULES).flat();

async function backups(host) {
  return (await fs.readdir(host.root)).filter((name) =>
    name.startsWith('settings.json.llm-bridge-backup-'));
}

test('permissions add builds the complete matrix and preserves foreign settings', async (t) => {
  const { host } = await fixture(t);
  const oldAllow = 'Bash(node bin/llm-bridge.mjs)';
  await writeSettings(host, {
    model: 'operator-model',
    permissions: {
      allow: ['Bash(foreign command)', oldAllow],
      deny: ['PowerShell(foreign command)'],
      ask: ['Bash(foreign ask)'],
    },
  });
  const localSettings = path.join(host.root, 'settings.local.json');
  await fs.writeFile(localSettings, 'operator-local-settings');

  const result = await permissions({ host, action: 'add' });
  assert.equal(result.added, 12);
  assert.equal(result.present, ALL_PERMISSION_RULES.length);
  assert.equal(result.total, ALL_PERMISSION_RULES.length);
  assert.equal(PERMISSION_RULES.allow.length, 4);
  assert.equal(PERMISSION_RULES.deny.length, 4);
  assert.equal(PERMISSION_RULES.ask.length, 4);
  const expectedAsk = ['Bash', 'PowerShell'].flatMap((tool) =>
    [`${tool}(llm-bridge model speed)`, `${tool}(llm-bridge model speed:*)`]);
  assert.deepEqual(new Set(PERMISSION_RULES.ask), new Set(expectedAsk));
  assert.equal(result.askCount, 0);
  assert.equal(result.output, `Added 12 permission rule strings. ${(await permissions({ host })).output}`);
  assert.doesNotMatch(result.output, /outranks allow/);

  const settings = await readSettings(host);
  assert.equal(settings.model, 'operator-model');
  assert.deepEqual(ownEntries(settings.permissions.allow, PERMISSION_RULES.allow), PERMISSION_RULES.allow);
  assert.deepEqual(ownEntries(settings.permissions.deny, PERMISSION_RULES.deny), PERMISSION_RULES.deny);
  assert.deepEqual(ownEntries(settings.permissions.ask, PERMISSION_RULES.ask), PERMISSION_RULES.ask);
  assert.deepEqual(settings.permissions.allow, ['Bash(foreign command)', oldAllow, ...PERMISSION_RULES.allow]);
  assert.ok(settings.permissions.deny.includes('PowerShell(foreign command)'));
  assert.ok(settings.permissions.ask.includes('Bash(foreign ask)'));
  assert.equal(await fs.readFile(localSettings, 'utf8'), 'operator-local-settings');
});

test('repeated permissions add is idempotent and does not create another backup', async (t) => {
  const { host } = await fixture(t);
  await writeSettings(host, { permissions: { allow: [], deny: [] } });

  const first = await permissions({ host, action: 'add' });
  const before = await backups(host);
  const second = await permissions({ host, action: 'add' });
  const settings = await readSettings(host);

  assert.equal(first.added, 12);
  assert.equal(second.added, 0);
  assert.equal(first.present, ALL_PERMISSION_RULES.length);
  assert.equal(second.present, ALL_PERMISSION_RULES.length);
  assert.equal(second.total, ALL_PERMISSION_RULES.length);
  // The 2026-09-07, 0.6.0 install incident made an already complete set sound like a failed add.
  assert.equal(second.output, (await permissions({ host })).output);
  assert.match(second.output, /Permissions: installed \(12\/12 own strings in allow\/deny\/ask\)/);
  assert.doesNotMatch(second.output, /Added 0/);
  assert.deepEqual(await backups(host), before);
  for (const [name, rules] of Object.entries(PERMISSION_RULES)) {
    for (const rule of rules) {
      assert.equal(settings.permissions[name].filter((entry) => entry === rule).length, 1, rule);
    }
  }
});

test('permissions remove takes back exact strings from allow, deny, and ask only', async (t) => {
  const { host } = await fixture(t);
  await permissions({ host, action: 'add' });
  const settings = await readSettings(host);
  settings.permissions.ask.push('Bash(foreign ask)');
  const moved = settings.permissions.allow.shift();
  const lookalike = `${PERMISSION_RULES.allow[0]} `;
  settings.permissions.ask.push(moved);
  settings.permissions.allow.push(lookalike);
  settings.permissions.allow.push(settings.permissions.ask.shift());
  settings.permissions.deny.push(settings.permissions.ask.shift());
  await writeSettings(host, settings);

  const result = await permissions({ host, action: 'remove' });
  const remaining = await readSettings(host);
  assert.equal(result.removed, 12);
  for (const name of ['allow', 'deny', 'ask']) {
    assert.deepEqual(ownEntries(remaining.permissions[name], ALL_PERMISSION_RULES), []);
  }
  assert.ok(remaining.permissions.allow.includes(lookalike));
  assert.deepEqual(remaining.permissions.ask, ['Bash(foreign ask)']);
});

test('OW-117 retirement matches exact pairs, previews duplicates, and backs up the original settings', async (t) => {
  const { host } = await fixture(t);
  const survivors = {
    model: 'operator-model',
    env: { EXAMPLE: 'operator-value' },
    permissions: {
      allow: ['Bash(node tools/bin/llm-bridge.mjs:*)', 'Bash(node bin/llm-bridge.mjs) '],
      deny: [PERMISSION_RULES.deny[0]],
      ask: ['Bash(node bin/llm-bridge.mjs)', 'PowerShell(operator command)'],
      defaultMode: 'default',
    },
  };
  const mixed = structuredClone(survivors);
  for (const { list, rule } of RETIRED_PERMISSION_RULES.entries) {
    mixed.permissions[list].unshift(rule);
    mixed.permissions[list].push(rule);
  }
  await writeSettings(host, mixed);
  const original = await fs.readFile(host.settingsPath, 'utf8');
  const status = await permissions({ host });
  assert.deepEqual(status.counts, { allow: 0, deny: 1, ask: 0 });
  assert.equal(status.askCount, 0);

  const matched = RETIRED_PERMISSION_RULES.entries.map((entry) => ({ ...entry, count: 2 }));
  const preview = await retirePermissionRules(host.settingsPath, { dryRun: true });
  assert.deepEqual(preview, { changed: false, removed: 24, matched });
  assert.equal(await fs.readFile(host.settingsPath, 'utf8'), original);
  assert.deepEqual(await backups(host), []);

  const result = await retirePermissionRules(host.settingsPath);
  assert.deepEqual(result, { changed: true, removed: 24, matched });
  assert.deepEqual(await readSettings(host), survivors);
  const saved = await backups(host);
  assert.equal(saved.length, 1);
  assert.equal(await fs.readFile(path.join(host.root, saved[0]), 'utf8'), original);

  const cleaned = await fs.readFile(host.settingsPath, 'utf8');
  assert.deepEqual(await retirePermissionRules(host.settingsPath), { changed: false, removed: 0, matched: [] });
  assert.equal(await fs.readFile(host.settingsPath, 'utf8'), cleaned);
  assert.deepEqual(await backups(host), saved);
});

test('permissions without an action reports absent, partial, and installed states', async (t) => {
  const { host } = await fixture(t);
  await writeSettings(host, { permissions: { allow: [], deny: [] } });

  assert.match((await permissions({ host })).output, /Permissions: absent \(0\/12/);
  await permissions({ host, action: 'add' });
  const complete = await permissions({ host });
  assert.equal(complete.complete, true);
  assert.equal(complete.askCount, 0);
  assert.deepEqual(complete.counts, { allow: 4, deny: 4, ask: 4 });
  assert.match(complete.output, /Permissions: installed \(12\/12 own strings in allow\/deny\/ask\)/);
  const settings = await readSettings(host);
  settings.permissions.deny.pop();
  settings.permissions.ask.pop();
  await writeSettings(host, settings);
  const partial = await permissions({ host });
  assert.equal(partial.complete, false);
  assert.equal(partial.askCount, 0);
  assert.deepEqual(partial.counts, { allow: 4, deny: 3, ask: 3 });
  assert.match(partial.output, /Permissions: partially installed \(10\/12/);
  assert.doesNotMatch(partial.output, /shadowed/);
});

/**
 * `ask` outranks `allow`, so a string the operator moved there keeps the questions coming after a
 * seemingly complete `add`. The command must say so instead of reporting a set it cannot deliver.
 */
test('permissions add names its own strings left sitting in ask', async (t) => {
  const { host } = await fixture(t);
  await permissions({ host, action: 'add' });
  const settings = await readSettings(host);
  settings.permissions.ask.push(settings.permissions.allow.shift());
  await writeSettings(host, settings);

  const partial = await permissions({ host });
  assert.equal(partial.state, 'partially installed, shadowed by ask');
  assert.equal(partial.present, 11);
  assert.equal(partial.askCount, 1);
  assert.match(partial.output, /shadowed by ask \(11\/12 .*outranks allow/);

  const result = await permissions({ host, action: 'add' });

  assert.equal(result.added, 1);
  assert.equal(result.askCount, 1);
  assert.equal(result.output, 'Added 1 permission rule string. Permissions: shadowed by ask (12/12 own strings in allow/deny/ask).'
    + ' 1 own string(s) also sit in ask, which outranks allow; they were left there.');
  assert.match(result.output, /1 own string\(s\) also sit in ask, which outranks allow/);
  assert.deepEqual((await readSettings(host)).permissions.ask, settings.permissions.ask);
});

/**
 * The count alone said 24/24 while one string sat in `ask` and kept the question alive — doctor
 * called that healthy during the Plan_22-1 live run. A complete set is only complete when nothing
 * shadows it.
 */
test('a complete set shadowed by ask is not reported as installed', async (t) => {
  const { host } = await fixture(t);
  await permissions({ host, action: 'add' });
  const settings = await readSettings(host);
  settings.permissions.ask.push(settings.permissions.allow[0]);
  await writeSettings(host, settings);

  const status = await permissions({ host });

  assert.equal(status.present, 12);
  assert.equal(status.complete, true);
  assert.equal(status.state, 'shadowed by ask');
  assert.match(status.output, /shadowed by ask \(12\/12 .*outranks allow/);
});

test('permissions without an action writes nothing at all', async (t) => {
  const { host } = await fixture(t);
  await permissions({ host, action: 'add' });
  const before = await fs.readFile(host.settingsPath, 'utf8');
  const beforeBackups = await backups(host);

  await permissions({ host });

  assert.equal(await fs.readFile(host.settingsPath, 'utf8'), before);
  assert.deepEqual(await backups(host), beforeBackups);
});

test('uninstall removes active and retired pairs even without an installation record', async (t) => {
  const { host } = await fixture(t);
  const foreign = 'Bash(foreign command)';
  const moved = 'Bash(node bin/llm-bridge.mjs)';
  const seeded = { permissions: { allow: [foreign], deny: [], ask: [moved] } };
  for (const { list, rule } of RETIRED_PERMISSION_RULES.entries) seeded.permissions[list].push(rule);
  await writeSettings(host, seeded);
  await permissions({ host, action: 'add' });

  const result = await uninstall({ host });
  const settings = await readSettings(host);
  assert.equal(result.exitCode, 1);
  assert.match(result.output, /Removed 24 permission rule strings/);
  assert.match(result.output, /not installed/);
  assert.deepEqual(settings, { permissions: { allow: [foreign], deny: [], ask: [moved] } });
});

test('uninstall dry-run counts permission strings without writing settings', async (t) => {
  const { host } = await fixture(t);
  const cloneRule = 'Bash(node bin/llm-bridge.mjs)';
  await writeSettings(host, { permissions: { allow: [cloneRule, cloneRule], ask: [cloneRule] } });
  await permissions({ host, action: 'add' });
  const before = await fs.readFile(host.settingsPath, 'utf8');
  const beforeBackups = await backups(host);

  const result = await uninstall({ host, dryRun: true });

  assert.equal(result.exitCode, 1);
  assert.match(result.output, /Would remove 14 permission rule strings/);
  assert.ok(result.output.includes(`Would retire ${cloneRule} from allow (2).`));
  assert.equal(await fs.readFile(host.settingsPath, 'utf8'), before);
  assert.deepEqual(await backups(host), beforeBackups);
});

test('a deny string copied into ask does not shadow the allow set', async (t) => {
  const { host } = await fixture(t);
  await permissions({ host, action: 'add' });
  const settings = await readSettings(host);
  settings.permissions.ask.push(PERMISSION_RULES.deny[0]);
  await writeSettings(host, settings);
  const status = await permissions({ host });
  assert.equal(status.state, 'installed');
  assert.equal(status.askCount, 0);
  assert.equal(status.present, 12);
});

test('an older allow/deny installation is partial until speed ask rules are installed', async (t) => {
  const { host } = await fixture(t);
  await writeSettings(host, { permissions: {
    allow: [...PERMISSION_RULES.allow], deny: [...PERMISSION_RULES.deny],
  } });
  const before = await permissions({ host });
  assert.equal(before.state, 'partially installed');
  assert.equal(before.present, 8);
  assert.equal(before.total, 12);
  assert.equal((await permissions({ host, action: 'add' })).added, 4);
  assert.equal((await permissions({ host })).state, 'installed');
});

// Plan_56: doctor must name all three lists its count includes, even when an allow is shadowed.
for (const [scenario, edit, state, level, present, shadow] of [
  ['complete', () => {}, 'installed', 'ok', 12, ''],
  ['partial', (rules) => rules.ask.pop(), 'partially installed', 'warn', 11, ''],
  ['shadowed', (rules) => rules.ask.push(rules.allow[0]), 'shadowed by ask', 'warn', 12, ', 1 shadowed by ask'],
  ['moved allow', (rules) => rules.ask.push(rules.allow.shift()),
    'partially installed, shadowed by ask', 'warn', 11, ', 1 shadowed by ask'],
]) {
  test(`doctor reports truthful permission counts and list names for a ${scenario} set`, async (t) => {
    const { host } = await fixture(t);
    await permissions({ host, action: 'add' });
    const settings = await readSettings(host);
    edit(settings.permissions);
    await writeSettings(host, settings);
    const result = await permissionsCheck(host);
    assert.equal(result.status, level);
    assert.equal(result.value, `${state} (${present}/12 own strings in allow/deny/ask${shadow})`);
  });
}
