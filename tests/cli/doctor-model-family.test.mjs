import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { test } from 'node:test';
import { diagnose, renderDoctor } from '../../cli/doctor.mjs';
import { InstalledModelCatalogueError } from '../../cli/installed-model-catalogue.mjs';
import { selectFamilyModel } from '../../src/home/lib/codex-model-family.mjs';
import { ENV_KEYS } from '../../src/home/lib/package-identity.mjs';
import { codexProbe, honestInstalledFixture, installedFixture, ownPackage, runsRootFixture } from './doctor-fixtures.mjs';

const familyRow = (result) => result.checks.find(({ key }) => key === 'modelFamily');

async function configuredHost(t, models) {
  await runsRootFixture(t);
  const { host } = await honestInstalledFixture(t);
  await fs.writeFile(host.brandConfigPath, JSON.stringify({ models }), 'utf8');
  return host;
}

test('doctor keeps exact model pins offline', async (t) => {
  const host = await configuredHost(t, { build: { model: 'gpt-6.1-sol' } });
  const reader = t.mock.fn();
  const result = await diagnose({ host, codexProbe, currentPackage: ownPackage, readModelFamilyCatalogue: reader });

  assert.equal(reader.mock.callCount(), 0);
  assert.equal(familyRow(result).status, 'ok');
  assert.match(familyRow(result).value, /no role uses a model family/i);
});

test('doctor previews two family roles from one catalogue read after retention', async (t) => {
  const host = await configuredHost(t, { build: { family: 'sol' }, scout: { family: 'astra' } });
  const rows = ['gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6.2-astra'].map((slug) => ({ slug, hidden: false }));
  const reader = t.mock.fn(async () => ({ rows, selectFamilyModel }));
  const result = await diagnose({ host, codexProbe, currentPackage: ownPackage, readModelFamilyCatalogue: reader });

  assert.equal(reader.mock.callCount(), 1);
  assert.equal(reader.mock.calls[0].arguments[0].env[ENV_KEYS.home], host.brandRoot);
  assert.equal(familyRow(result).status, 'ok');
  // OW-094 B6b places the preview directly after the other run-config row.
  assert.equal(result.checks[result.checks.findIndex(({ key }) => key === 'retention') + 1].key, 'modelFamily');
  const rendered = renderDoctor(result);
  assert.match(rendered, /\[ok\] modelFamily: Family preview/);
  assert.match(rendered, /build: family sol -> gpt-6\.2-sol/);
  assert.match(rendered, /scout: family astra -> gpt-6\.2-astra/);
  assert.match(rendered, /newest listed model now and is re-resolved on each fresh launch/);
});

test('doctor warns once on a failed family read and preserves its exit code', async (t) => {
  const host = await configuredHost(t, { build: { family: 'sol' }, scout: { family: 'astra' } });
  const reader = t.mock.fn(async () => { throw new Error('catalogue connection timed out after retry'); });
  const result = await diagnose({ host, codexProbe, currentPackage: ownPackage, readModelFamilyCatalogue: reader });

  assert.equal(reader.mock.callCount(), 1);
  assert.deepEqual(familyRow(result), {
    key: 'modelFamily', status: 'warn', value: 'catalogue connection timed out after retry',
  });
  assert.equal(result.exitCode, 0, renderDoctor(result));
  assert.equal(result.checks.find(({ key }) => key === 'codex').status, 'ok');
});

test('doctor warns with the old-home update message', async (t) => {
  const host = await configuredHost(t, { build: { family: 'sol' } });
  const message = `Installed model preview is unavailable in ${host.brandRoot}. Missing or incompatible lib/codex-model-family.mjs. Run llm-bridge update.`;
  const result = await diagnose({
    host, codexProbe, currentPackage: ownPackage,
    readModelFamilyCatalogue: async () => { throw new InstalledModelCatalogueError(message); },
  });

  assert.equal(familyRow(result).status, 'warn');
  assert.equal(familyRow(result).value, message);
  assert.equal(result.exitCode, 0, renderDoctor(result));
});

test('a selector refusal reports its role and leaves another role\'s candidate visible', async (t) => {
  const host = await configuredHost(t, { build: { family: 'sol' }, scout: { family: 'astra' } });
  const rows = [{ slug: 'gpt-6.2-astra', hidden: false }];
  const result = await diagnose({
    host, codexProbe, currentPackage: ownPackage,
    readModelFamilyCatalogue: async () => ({ rows, selectFamilyModel }),
  });

  assert.equal(familyRow(result).status, 'warn');
  assert.match(familyRow(result).value, /build: family sol -> candidate unavailable \(No listed Codex model in family sol\.\)/);
  assert.match(familyRow(result).value, /scout: family astra -> gpt-6\.2-astra/);
  assert.equal(result.exitCode, 0, renderDoctor(result));
});

test('doctor warns with the invalid run config reason before looking up families', async (t) => {
  const host = await configuredHost(t, { build: { model: 'gpt-6.1-sol', family: 'sol' } });
  const reader = t.mock.fn();
  const result = await diagnose({ host, codexProbe, currentPackage: ownPackage, readModelFamilyCatalogue: reader });

  assert.equal(reader.mock.callCount(), 0);
  const retention = result.checks.find(({ key }) => key === 'retention');
  assert.equal(retention.status, 'fail');
  assert.equal(familyRow(result).status, 'warn');
  assert.match(familyRow(result).value, /Please keep one of model or family/);
  assert.equal(retention.value, `invalid configuration: ${familyRow(result).value}`);
  assert.equal(result.exitCode, 1);
});

test('doctor warns with the unreadable run config reason before looking up families', async (t) => {
  await runsRootFixture(t);
  const { host } = await installedFixture(t);
  await fs.mkdir(host.brandConfigPath);
  const reader = t.mock.fn();
  const result = await diagnose({ host, codexProbe, currentPackage: ownPackage, readModelFamilyCatalogue: reader });

  assert.equal(reader.mock.callCount(), 0);
  assert.equal(familyRow(result).status, 'warn');
  assert.match(familyRow(result).value, /cannot be read \([A-Z]+\)/);
  assert.equal(result.checks.find(({ key }) => key === 'retention').value,
    `invalid configuration: ${familyRow(result).value}`);
});
