/** OW-098 D60: Run the standalone Linux user-scope qualification and retain its evidence. */
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { release } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { collectCase } from './linux-scope-cases.mjs';
import { parseCommand, verdict } from './linux-scope-facts.mjs';
import { optional, publish, read, systemctl } from './linux-scope-roles.mjs';

const PREFIX = 'ow098-d60-';
const BUDGET_MS = 225_000;

function inspectRoot(requested) {
  const absolute = resolve(requested);
  const stat = lstatSync(absolute);
  if (!stat.isDirectory() || stat.uid !== process.geteuid() || readdirSync(absolute).length) {
    throw new Error('--root must be an existing, empty directory owned by the caller');
  }
  return realpathSync(absolute);
}

function artifacts(dir) {
  return Object.fromEntries(readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return [[entry.name, artifacts(path)]];
    if (entry.isFile()) return [[entry.name, optional(() => read(path))]];
    return [];
  }));
}

function print(row) {
  console.log(`${row.status} ${row.name} - ${row.reason}`);
}

async function listRemaining(root, prefix) {
  const attempts = [];
  const deadline = performance.now() + 6_000;
  for (;;) {
    const result = await systemctl(root, ['list-units', '--all', '--plain', '--no-legend', `${prefix}*`]);
    attempts.push(result);
    if (result.code !== 0 || result.error) return { status: 'UNKNOWN', units: null, attempts };
    const units = result.stdout.split('\n').map((line) => line.trim().split(/\s+/)[0])
      .filter((name) => name.startsWith(prefix));
    if (!units.length || performance.now() >= deadline) {
      return { status: units.length ? 'FAIL' : 'PASS', units, attempts };
    }
    await sleep(200);
  }
}

async function main() {
  let command;
  try {
    command = parseCommand(process.argv.slice(2), {
      platform: process.platform, uid: process.getuid?.() && process.geteuid?.(),
      version: process.versions.node, inspectRoot,
    });
  } catch (error) {
    console.error(`REFUSED - ${error.message}`);
    process.exitCode = 1;
    return;
  }
  const { root, cases } = command;
  const prefix = `${PREFIX}${randomUUID()}-`;
  const facts = { prefix, root, platform: process.platform, node: process.version,
    kernel: release(), uid: process.getuid(), started: new Date().toISOString(),
    requested: cases, cases: [] };
  const save = () => publish(root, 'facts', facts);
  const deadline = performance.now() + BUDGET_MS;
  const watchdog = setTimeout(() => {
    for (const name of cases.slice(facts.cases.length)) {
      const row = { name, status: 'UNKNOWN', reason: 'Overall deadline reached' };
      facts.cases.push(row);
      print(row);
    }
    facts.cleanup ??= { status: 'UNKNOWN', reason: 'Overall deadline reached' };
    save();
    console.error('UNKNOWN final units - Overall deadline reached');
    process.exit(1);
  }, BUDGET_MS);
  let sequence = 0;
  try {
    save();
    facts.systemdVersion = await systemctl(root, ['--version']);
    for (const name of cases) {
      const dir = join(root, name);
      const observations = {};
      let result;
      try {
        if (performance.now() > deadline - 25_000) throw new Error('Insufficient time before the overall deadline');
        mkdirSync(dir, { mode: 0o700 });
        await collectCase(name, { dir, prefix, next: () => ++sequence }, observations);
        observations.artifacts = artifacts(dir);
        result = verdict(name, observations);
        if (result.status !== 'FAIL' && observations.error) {
          result = { status: 'UNKNOWN', reason: observations.error.message };
        }
        if (result.status === 'PASS' && observations.fixtures?.some(({ cleanupError }) => cleanupError)) {
          result = { status: 'UNKNOWN', reason: 'Could not confirm all fixture exits' };
        }
      } catch (error) {
        result = { status: 'UNKNOWN', reason: error.message };
      }
      const row = { name, ...result, observations };
      print(row);
      facts.cases.push(row);
      save();
    }
    facts.cleanup = await listRemaining(root, prefix);
    console.log(`${facts.cleanup.status} final units - ${facts.cleanup.units?.join(', ') || (
      facts.cleanup.units ? 'none remain' : 'listing failed')}`);
    if (facts.cleanup.status !== 'PASS' || facts.cases.some(({ status }) => status !== 'PASS')) process.exitCode = 1;
    facts.finished = new Date().toISOString();
    save();
  } finally {
    clearTimeout(watchdog);
  }
}

await main();
