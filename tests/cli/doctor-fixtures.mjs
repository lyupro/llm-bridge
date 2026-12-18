/**
 * Host fixtures shared by the doctor test files.
 *
 * Split out when tests/cli/doctor.test.mjs crossed the 400-line gate: the runtime checks
 * (retention, working runs) are a separate responsibility from installation and file integrity,
 * but both need the same installed host. Copying the fixture into the second file would let the
 * two drift, which is the failure the fixture itself guards against.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';
import { resolveHost } from '../../cli/hosts.mjs';
import { install } from '../../cli/install.mjs';
import {
  buildInstallPlan,
  HOOK_DEFINITIONS,
  readInstallRecord,
  recordTarget,
  writeInstallRecord,
} from '../../cli/manifest.mjs';
import { copyPlannedFile, planHomeWriter } from '../../cli/copy.mjs';
import { SANDBOX_PROBE_MARKER } from '../../src/home/lib/runner/sandbox-probe.mjs';

export const ownPackage = { name: '@lyupro/llm-bridge', version: '0.1.0' };
export const codexProbe = () => ({ available: true, value: 'codex-cli 1.2.3' });

export async function recordingCodexFixture(t) {
  const root = makeTempTree('doctor-codex-');
  t.after(() => removeTempTree(root));
  const script = path.join(root, 'codex');
  const log = path.join(root, 'calls.jsonl');
  await fs.writeFile(script, `#!/usr/bin/env node
/** Records doctor probes and responds without starting a sandbox. */
const fs = require('node:fs');
const args = process.argv.slice(2);
const marker = ${JSON.stringify(SANDBOX_PROBE_MARKER)};
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n', 'utf8');
if (args.length === 1 && args[0] === '--version') {
  console.log('codex-cli 1.2.3');
} else if (args[0] === 'sandbox' && args.includes('-c') && args.at(-1) === marker) {
  console.log(marker);
} else if (args[0] === 'sandbox' && args.includes('powershell.exe')) {
  console.log('llm-bridge-sandbox-pythonutf8=1\\nllm-bridge-sandbox-no-python');
} else {
  console.error('Unexpected doctor Codex probe: ' + JSON.stringify(args));
  process.exitCode = 2;
}
`, { encoding: 'utf8', mode: 0o755 });
  if (process.platform === 'win32') {
    await fs.writeFile(path.join(root, 'codex.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, 'utf8');
  }
  const readCalls = async () =>
    (await fs.readFile(log, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line));
  return {
    path: [root, process.env.PATH].join(path.delimiter),
    // OW-134 D5: without an installed transaction module, Windows doctor must not start a sandbox at all.
    async assertNoSandboxChecks(output) {
      assert.deepEqual(await readCalls(), [['--version']]);
      for (const mode of ['read-only', 'workspace-write']) {
        assert.ok(output.includes(`[warn] sandbox:${mode}: not probed: `), output);
      }
      assert.ok(output.includes('shared sandbox record was not touched: '), output);
    },
    async assertSandboxChecks(output) {
      const calls = await readCalls();
      assert.deepEqual(calls[0], ['--version']);
      const modes = ['read-only', 'workspace-write'];
      if (process.platform === 'win32' || process.platform === 'linux') {
        const probes = calls.filter((args) => args.at(-1) === SANDBOX_PROBE_MARKER);
        assert.deepEqual(probes.map((args) => args.find((arg) => arg.startsWith('sandbox_mode='))),
          modes.map((mode) => `sandbox_mode=${mode}`));
        for (const mode of modes) assert.ok(output.includes(`[ok] sandbox:${mode}:`), output);
      } else {
        assert.deepEqual(calls, [['--version']]);
        for (const mode of modes) {
          assert.ok(output.includes(`[warn] sandbox:${mode}: not probed on ${process.platform}:`), output);
        }
      }
    },
  };
}

export async function hostFixture(t) {
  const root = makeTempTree('bridge-doctor-');
  t.after(() => removeTempTree(root));
  return resolveHost({
    host: root,
    codexHome: path.join(root, 'codex-home'),
    brandRoot: path.join(root, 'brand'),
  });
}

// OW-072: a healthy doctor baseline needs the real package image, not placeholder hooks.
export async function honestInstalledFixture(t) {
  const host = await hostFixture(t);
  assert.equal((await install({ host })).exitCode, 0);
  return { host, record: await readInstallRecord(host) };
}

export async function installedFixture(t) {
  const host = await hostFixture(t);
  const hostPlan = (await buildInstallPlan(host))
    .filter((item) => (path.dirname(item.target) === host.agentsDir && item.target.endsWith('.md'))
      || path.dirname(item.target) === host.rulesDir);
  const hookFiles = [...new Set(HOOK_DEFINITIONS.map(({ file }) => file))];
  const files = [
    { root: 'claude', path: 'agents/llm-bridge/run-codex.mjs' },
    { root: 'claude', path: 'agents/llm-bridge/required-inputs.mjs' },
    ...hostPlan.map((item) => ({ root: item.root, path: item.relativeToRoot })),
    ...hookFiles.map((file) => ({ root: 'brand', path: `hooks/${file}` })),
  ];
  for (const file of files) {
    const target = recordTarget(host, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, file.root === 'brand' ? 'process.exitCode = 0;\n' : file.path);
  }
  const { writer, idFor } = planHomeWriter(host.brandRoot, hostPlan);
  for (const item of hostPlan) await copyPlannedFile(item, host.brandRoot, { writer, id: idFor(item) });
  const record = {
    ...ownPackage,
    installedAt: '2026-08-02T10:00:00.000Z',
    mode: 'copy',
    files,
    hooks: [
      ...HOOK_DEFINITIONS.map(({ event, file }) => ({
        event,
        root: 'brand',
        path: `hooks/${file}`,
        command: `node "${path.join(host.brandRoot, 'hooks', file)}"`,
        form: 'path',
      })),
    ],
  };
  await writeInstallRecord(host, record);
  // Registered from the definitions, not from literals: doctor compares the matcher it finds
  // against the one the installer would write, so a fixture with its own copy would report a
  // healthy host green while the real one drifted.
  const hooks = {};
  for (const definition of HOOK_DEFINITIONS) {
    const recorded = record.hooks.find((hook) => hook.event === definition.event
      && path.basename(hook.path) === definition.file);
    hooks[definition.event] ??= [];
    hooks[definition.event].push({
      matcher: definition.matcher,
      hooks: [{ type: 'command', command: recorded.command }],
    });
  }
  await fs.writeFile(host.settingsPath, JSON.stringify({ hooks }));
  return { host, record };
}

export async function runsRootFixture(t) {
  const root = makeTempTree('bridge-runs-');
  const previous = process.env.LLM_BRIDGE_RUNS_ROOT;
  process.env.LLM_BRIDGE_RUNS_ROOT = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.LLM_BRIDGE_RUNS_ROOT;
    else process.env.LLM_BRIDGE_RUNS_ROOT = previous;
    await removeTempTree(root);
  });
  return root;
}
