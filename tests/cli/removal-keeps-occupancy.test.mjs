import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { resolveHost } from '../../cli/hosts.mjs';
import { buildHomeRemovalPlan } from '../../cli/home-removal-plan.mjs';
import { executeHomePlan } from '../../cli/home-plan-execute.mjs';
import { withLifecycle } from '../../cli/lifecycle-transaction.mjs';
import { runPurgePreflight, planRefusals } from '../../cli/purge-preflight.mjs';
import { outcomeLines, planLines } from '../../cli/removal-outcomes.mjs';
import { resolveBrandHome, resolveOccupancyRoot } from '../../src/home/lib/brand-home.mjs';
import {
  buildOccupancyMarker, OCCUPANCY_MARKER_FILE, occupancyRecordFile,
} from '../../src/home/lib/occupancy-format.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

const occupancyDirectory = 'state/occupancy';
const treeKey = 'a'.repeat(64);
const marker = `${occupancyDirectory}/${OCCUPANCY_MARKER_FILE}`;
const treeRecord = `${occupancyDirectory}/${occupancyRecordFile(treeKey)}`;
const evidence = `${occupancyDirectory}/nested/evidence.json`;
const image = 'lib/image.mjs';
const sibling = 'state/occupancy-archive/image.mjs';
const diagnostics = 'state/diagnostics/order-gate.last.json';
const since = '2026-12-11T18:00:00Z';

async function write(root, relative, content) {
  const file = path.join(root, relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, 'utf8');
}

async function fixture(t, { override = false, recordState = 'valid' } = {}) {
  const root = makeTempTree('removal-keeps-occupancy-');
  t.after(() => removeTempTree(root));
  const profile = path.join(root, 'profile');
  // Every account folder the plan resolves must come from the fixture, as it does when a purge executes it.
  t.mock.method(os, 'userInfo', () => ({ homedir: profile }));
  const defaultHome = resolveBrandHome({ homedir: profile, env: {} }).root;
  const brandRoot = override ? `${defaultHome}-override` : defaultHome;
  const occupancyRoot = resolveOccupancyRoot({ userHomedir: profile });
  const host = resolveHost({ host: path.join(root, 'host'), codexHome: path.join(root, 'codex'), brandRoot });
  const packageRoot = path.join(root, 'package');
  const occupancyFiles = new Map([
    [marker, JSON.stringify(buildOccupancyMarker({ treeKeys: [treeKey] }))],
    [treeRecord, JSON.stringify({
      format: 'llm-bridge-occupancy-record', version: 1, treeKey, state: 'active', since,
      runDir: path.join(root, 'runs'), runId: 'fixture', token: 'fixture-token',
      launcher: { pid: 1, startedAt: 1 }, worker: { pid: 2, startedAt: 2 },
    })],
    [evidence, '{}'],
  ]);
  // Matching image evidence would permit deletion even under occupancy without D39 protection.
  for (const [relative, content] of [...occupancyFiles, [image, '// image'], [sibling, '// sibling']]) {
    await write(brandRoot, relative, content);
    await write(path.join(packageRoot, 'src', 'home'), relative, content);
  }
  await write(brandRoot, diagnostics, '{}');
  if (recordState === 'valid') {
    await write(brandRoot, '.installed.json', JSON.stringify({
      format: 2, name: 'llm-bridge', mode: 'copy', inventory: 'incomplete', owners: {}, image: { files: [] },
    }));
  } else if (recordState === 'corrupt') {
    await write(brandRoot, '.installed.json', '{');
  }
  return { host, packageRoot, occupancyRoot, occupancyFiles };
}

function planInput({ host, packageRoot }, command) {
  return { host, packageRoot, command, imagePolicy: { remove: true, reason: command } };
}

function assertProtection(plan, host) {
  const directories = new Map(plan.directories.map((entry) => [entry.relative, entry.action]));
  for (const relative of ['', 'state', occupancyDirectory, `${occupancyDirectory}/nested`]) {
    assert.equal(directories.get(relative), 'keep', `directory ${relative || '(brand root)'}`);
  }
  const rows = new Map(plan.rows.map((row) => [row.relative, row.action]));
  for (const relative of [occupancyDirectory, marker, treeRecord, evidence]) {
    assert.equal(rows.get(relative), 'keep', relative);
  }
  assert.ok(planLines(plan, { host }).includes('Would leave brand/state/occupancy (working-tree occupancy)'));
}

async function execute(f, plan) {
  const { host, packageRoot } = f;
  const options = { detached: true, imageMembers: plan.imageMembers };
  if (plan.command === 'uninstall') return executeHomePlan(host, plan, options);

  // Purge authorizes the exact plan its preflight builds.
  return withLifecycle(host, 'purge', async (ticket) => {
    const preflight = await runPurgePreflight({
      host, packageRoot, ticket, liveRunCheck: async () => ({ verdict: 'clear' }),
      options: { isTTY: true, prompt: async () => true, candidates: [] },
    });
    assert.equal(preflight.verdict, 'authorized');
    assert.deepEqual(preflight.plan, plan);
    return executeHomePlan(host, preflight.plan, { ...options, authorization: preflight.authorization });
  });
}

for (const command of ['uninstall', 'purge']) {
  test(`default-home ${command} keeps occupancy data and removes the eligible files around it`, async (t) => {
    const f = await fixture(t);
    const { host, occupancyRoot, occupancyFiles } = f;
    const plan = await buildHomeRemovalPlan({ ...planInput(f, command), occupancyRoot });
    assert.equal(plan.recordState, 'valid');
    assert.equal(plan.record.operation, 'delete');
    assertProtection(plan, host);

    const { outcomes } = await execute(f, plan);
    assert.ok(outcomeLines(outcomes, { host }).includes('Left brand/state/occupancy (working-tree occupancy)'));
    for (const [relative, content] of occupancyFiles) {
      assert.equal(await fs.readFile(path.join(host.brandRoot, relative), 'utf8'), content);
    }
    for (const relative of ['.installed.json', 'lib', 'state/occupancy-archive']) {
      await assert.rejects(fs.stat(path.join(host.brandRoot, relative)), { code: 'ENOENT' });
    }
    assert.deepEqual(await fs.readdir(host.brandRoot), ['state']);
    assert.deepEqual((await fs.readdir(path.join(host.brandRoot, 'state'))).sort(),
      command === 'purge' ? ['occupancy'] : ['diagnostics', 'occupancy']);
    if (command === 'uninstall') assert.equal(await fs.readFile(path.join(host.brandRoot, diagnostics), 'utf8'), '{}');
  });

  test(`${command} leaves a disjoint brand home's removal plan unchanged`, async (t) => {
    const f = await fixture(t, { override: true });
    const input = planInput(f, command);
    const withDefault = await buildHomeRemovalPlan(input);
    assert.deepEqual(await buildHomeRemovalPlan({ ...input, occupancyRoot: f.occupancyRoot }), withDefault);
    assert.equal(withDefault.rows.find((row) => row.relative === marker).action, 'remove');
    assert.equal(withDefault.directories.find((entry) => entry.relative === '').action, 'remove-if-empty');
  });

  test(`${command} keeps occupancy with a missing installation record`, async (t) => {
    const f = await fixture(t, { recordState: 'missing' });
    const plan = await buildHomeRemovalPlan({ ...planInput(f, command), occupancyRoot: f.occupancyRoot });
    assert.equal(plan.recordState, 'missing');
    assert.equal(plan.record.operation, 'none');
    assert.equal(plan.blocked, false);
    assertProtection(plan, f.host);
    const { outcomes } = await execute(f, plan);
    assert.equal(outcomes.find((entry) => entry.relative === marker).result, 'kept');
    assert.equal(outcomes.find((entry) => entry.relative === image).result, 'removed');
  });

  test(`${command} leaves no occupancy row or kept directory when the store was never created`, async (t) => {
    const f = await fixture(t);
    const absent = path.join(f.host.brandRoot, 'state', 'occupancy-never-created');
    const plan = await buildHomeRemovalPlan({ ...planInput(f, command), occupancyRoot: absent });
    assert.equal(plan.rows.some((row) => row.relative === 'state/occupancy-never-created'), false);
    assert.equal(plan.directories.find((entry) => entry.relative === '').action, 'remove-if-empty');
  });

  test(`${command} protects occupancy without clearing a corrupt-record refusal`, async (t) => {
    const f = await fixture(t, { recordState: 'corrupt' });
    const plan = await buildHomeRemovalPlan({ ...planInput(f, command), occupancyRoot: f.occupancyRoot });
    assert.equal(plan.recordState, 'corrupt');
    assert.equal(plan.record.operation, 'retain');
    assert.equal(plan.blocked, true);
    assertProtection(plan, f.host);
    if (command === 'purge') assert.match(planRefusals(plan, f.host).join('\n'), /installation record.*unreadable/);
  });
}
