/** Verifies that OW-134 D5 keeps Windows doctor probes inside the shared setup transaction. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { sandboxChecks } from '../../cli/doctor-sandbox.mjs';
import { check } from '../../cli/doctor-format.mjs';
import { parseJsonText } from '../../src/home/lib/json-file.mjs';
import { sandboxSetupIdentity, sandboxSetupKey } from '../../src/home/lib/runner/sandbox-setup-identity.mjs';
import { refreshSandboxSetup } from '../../src/home/lib/runner/sandbox-setup-transaction.mjs';
import { withTempTree } from '../temp-tree.mjs';

const codex = { executable: path.resolve('fixture-codex'), versionLine: 'codex-cli 1.2.3' };
const modes = ['sandbox:read-only', 'sandbox:workspace-write'];
const agents = ['codex-scout', 'codex-build'];
const retryAt = '2026-12-16T12:34:56.000Z';
const localTime = new Date(retryAt).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'medium' });
const clean = { outcome: 'alive', reason: 'Probe completed.', attempts: [{ completion: 'closed' }] };
const cutShort = { outcome: 'inconclusive', reason: 'The probe timed out.', attempts: [{ completion: 'timeout' }] };

function options(cwd, refresh, probe) {
  const homeRoot = path.join(cwd, 'installed-home');
  return {
    codexAvailable: true, codex, cwd, homeRoot, platform: 'win32', probe,
    loadSandboxSetup: async () => ({ root: homeRoot, sandboxSetup: { refreshSandboxSetup: refresh } }),
  };
}

for (const { label, refresh, reason, cache, loadError } of [
  {
    label: 'load failure',
    loadError: 'The installed setup API is unavailable. Run llm-bridge update.',
    reason: 'The installed setup API is unavailable. Run llm-bridge update.',
    cache: 'shared sandbox record was not touched: The installed setup API is unavailable. Run llm-bridge update.',
  },
  {
    label: 'unsupported platform',
    refresh: () => ({ state: 'unsupported' }),
    reason: 'the installed home does not support the setup lock on this platform',
    cache: 'not touched: the installed home does not support the setup lock on this platform',
  },
  {
    label: 'lock contention',
    refresh: () => ({ state: 'contended' }),
    reason: 'another sandbox check holds the setup lock; rerun llm-bridge doctor',
    cache: 'another sandbox check holds the setup lock; shared sandbox record was not touched; rerun llm-bridge doctor',
  },
  {
    label: 'cooldown',
    refresh: () => ({ state: 'deferred', retryAt }),
    reason: `an earlier sandbox check did not finish; rerun llm-bridge doctor after ${localTime}`,
    cache: `an earlier sandbox check did not finish; rerun llm-bridge doctor after ${localTime}`,
  },
  {
    label: 'storage failure',
    refresh: () => ({ state: 'storage-failed', error: new Error('record access denied') }),
    reason: 'record access denied',
    cache: 'shared sandbox record could not be read or written: record access denied',
  },
  {
    label: 'identity or lock failure',
    refresh: () => { throw new Error('identity access denied'); },
    reason: 'sandbox setup lock could not be acquired: identity access denied; rerun llm-bridge doctor',
    cache: 'sandbox setup lock could not be acquired; shared sandbox record was not touched: identity access denied',
  },
  {
    label: 'a malformed cooldown date',
    refresh: () => ({ state: 'deferred', retryAt: 'bad-date' }),
    reason: 'an earlier sandbox check did not finish; rerun llm-bridge doctor after the two-minute pause ends',
    cache: 'an earlier sandbox check did not finish; rerun llm-bridge doctor after the two-minute pause ends',
  },
]) {
  test(`doctor warns without probing on ${label}`, async () => {
    await withTempTree('doctor-setup-blocked-', async (cwd) => {
      let probes = 0;
      const input = options(cwd, refresh, () => { probes += 1; return clean; });
      if (loadError) input.loadSandboxSetup = async () => ({ error: loadError });
      assert.deepEqual(await sandboxChecks(input), [
        ...modes.map((mode) => check(mode, 'warn', `not probed: ${reason}; folder: ${cwd} (current folder)`)),
        check('sandboxCache', 'warn', cache),
      ]);
      assert.equal(probes, 0);
    });
  });
}

for (const { label, state, publication, probeResults, expectedCache } of [
  {
    label: 'a clean refresh',
    state: 'checked',
    publication: { state: 'skipped', reason: 'force-live' },
    probeResults: [clean, { ...clean, reason: 'Workspace probe completed.' }],
    expectedCache: check('sandboxCache', 'ok', 'cleared; the next run probes the sandbox once'),
  },
  {
    label: 'a publication error',
    state: 'checked',
    publication: { state: 'failed', error: new Error('record write denied') },
    probeResults: [clean, { ...clean, reason: 'Workspace probe completed.' }],
    expectedCache: check('sandboxCache', 'warn',
      'the result could not be recorded, so the next check may wait up to two minutes: record write denied'),
  },
  {
    label: 'a publication skipped after record replacement',
    state: 'checked',
    publication: { state: 'skipped', reason: 'pending-replaced' },
    probeResults: [clean, { ...clean, reason: 'Workspace probe completed.' }],
    expectedCache: check('sandboxCache', 'warn',
      'the result could not be recorded, so the next check may wait up to two minutes: pending-replaced'),
  },
  {
    label: 'an unexpected publication without details',
    state: 'checked',
    publication: { state: 'published' },
    probeResults: [clean, { ...clean, reason: 'Workspace probe completed.' }],
    expectedCache: check('sandboxCache', 'warn',
      'the result could not be recorded, so the next check may wait up to two minutes: published'),
  },
  {
    label: 'a cut-short first probe',
    state: 'interrupted',
    probeResults: [cutShort],
    expectedCache: check('sandboxCache', 'warn',
      `the check did not finish; the next sandbox check can start after ${localTime}`),
  },
]) {
  test(`doctor returns the raw probes in order and formats rows for ${label}`, async () => {
    await withTempTree('doctor-setup-results-', async (cwd) => {
      const calls = [];
      const rows = await sandboxChecks(options(cwd, async (_options, { check: run }) => {
        const result = await run();
        assert.ok(Array.isArray(result));
        assert.equal(result.length, probeResults.length);
        result.forEach((raw, index) => assert.equal(raw, probeResults[index]));
        return { state, result, publication, retryAt };
      }, ({ agent }) => {
        calls.push(agent);
        return probeResults[calls.length - 1];
      }));
      assert.deepEqual(calls, agents.slice(0, probeResults.length));
      const folder = `${cwd} (current folder)`;
      const expectedProbeRows = probeResults.length === 2 ? [
        check(modes[0], 'ok', `Probe completed; probed folder: ${folder}`),
        check(modes[1], 'ok', `Workspace probe completed; probed folder: ${folder}`),
      ] : [
        check(modes[0], 'warn', `readiness not established: The probe timed out; probed folder: ${folder}`),
        check(modes[1], 'warn', `not probed: the read-only probe was inconclusive; rerun llm-bridge doctor; probed folder: ${folder}`),
      ];
      assert.deepEqual(rows, [...expectedProbeRows, expectedCache]);
    });
  });
}

test('doctor propagates an unknown transaction state without starting probes', async () => {
  await withTempTree('doctor-setup-unknown-', async (cwd) => {
    await assert.rejects(sandboxChecks(options(cwd, () => ({ state: 'unexpected' }),
      () => assert.fail('unknown state ran a probe'))), /unknown sandbox refresh state: unexpected/);
  });
});

test('doctor and the real transaction leave clean checks ready and defer after a cut-short check', async (t) => {
  // Exercise the Windows API gate with the test host's kernel lock and an isolated setup.
  t.mock.method(os, 'platform', () => 'win32');
  await withTempTree('doctor-setup-transaction-', async (cwd) => {
    const root = path.join(cwd, 'records');
    const env = { CODEX_HOME: path.join(cwd, 'codex') };
    const setupKey = sandboxSetupKey(sandboxSetupIdentity({ env }));
    const file = path.join(root, `${setupKey}.json`);
    const readRecord = async () => parseJsonText(file, await fs.readFile(file, 'utf8'));
    const refresh = (input, callbacks) => refreshSandboxSetup({ ...input, env, root }, callbacks);
    const calls = [];
    let result = clean;
    const input = options(cwd, refresh, async ({ agent }) => {
      calls.push(agent);
      assert.equal((await readRecord()).state, 'pending');
      return result;
    });

    const ready = await sandboxChecks(input);
    assert.deepEqual(calls, agents);
    assert.equal((await readRecord()).state, 'ready');
    assert.deepEqual(ready[2], check('sandboxCache', 'ok', 'cleared; the next run probes the sandbox once'));

    result = cutShort;
    calls.length = 0;
    const interrupted = await sandboxChecks(input);
    assert.deepEqual(calls, ['codex-scout']);
    const cooldown = await readRecord();
    assert.equal(cooldown.state, 'cooldown');
    assert.equal(cooldown.cooldownReason, 'interrupted');
    const retryTime = new Date(cooldown.retryAt).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'medium' });
    assert.deepEqual(interrupted[2], check('sandboxCache', 'warn',
      `the check did not finish; the next sandbox check can start after ${retryTime}`));

    calls.length = 0;
    const deferred = await sandboxChecks(input);
    assert.deepEqual(calls, []);
    assert.deepEqual(await readRecord(), cooldown);
    assert.deepEqual(deferred[2], check('sandboxCache', 'warn',
      `an earlier sandbox check did not finish; rerun llm-bridge doctor after ${retryTime}`));
  });
});
