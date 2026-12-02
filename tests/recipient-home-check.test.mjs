/** Tests offline recipient home checks against prepared homes and filesystem drift. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { checkRecipientHome } from '../src/home/lib/recipient-home-check.mjs';
import { prepareRecipientHome } from '../src/home/lib/recipient-provision.mjs';
import { decodeRecipientRecord, encodeRecipientRecord } from '../src/home/lib/recipient-record.mjs';
import { makeTempTree } from './temp-tree.mjs';

const WORKSPACE = '48412447-29d7-4b13-94da-ca63f34c45ec';
const RULES_BYTES = Buffer.from('# managed rules\n', 'utf8');
const refusal = (reason, which) => ({ code: `ERECIPIENTHOME_${reason}`, which });

async function fixture() {
  const homeRoot = makeTempTree('recipient-home-check-');
  await prepareRecipientHome(homeRoot, { rulesBytes: RULES_BYTES, workspaceUuid: WORKSPACE });
  const { status, body } = decodeRecipientRecord(fs.readFileSync(path.join(homeRoot, 'state', 'recipient.json')));
  assert.equal(status, 'enrolling');
  const generation = path.join(homeRoot, body.home);
  const rules = path.join(generation, 'rules');
  return {
    homeRoot, body,
    directories: { recipient: path.dirname(generation), generation, 'rules-directory': rules },
    file: path.join(rules, 'llm-bridge.rules'),
  };
}

function createLink(t, target, link, type) {
  try {
    fs.symlinkSync(target, link, type);
  } catch (error) {
    if (!['EACCES', 'EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
    t.skip(`Cannot create a ${type} link on this filesystem (${error.code}).`);
    return false;
  }
  return true;
}

test('accepts a prepared home in enrolling and enrolled states and returns a frozen snapshot', async () => {
  const { homeRoot, body } = await fixture();
  const expected = { generation: body.generation, home: body.home, rules_sha256: body.rules_sha256 };
  const snapshot = checkRecipientHome(homeRoot, body);
  assert.deepEqual(snapshot, expected);
  assert.ok(Object.isFrozen(snapshot));

  const enrolled = decodeRecipientRecord(encodeRecipientRecord({
    ...body, state: 'enrolled', workspace_uuid: WORKSPACE, route: 'openai-builtin',
    login_method: 'chatgpt', enrolled_at: body.updated_at,
  }));
  assert.equal(enrolled.status, 'enrolled');
  assert.deepEqual(checkRecipientHome(homeRoot, enrolled.body), expected);
});

test('refuses a preparing record even when the rules are already present', async () => {
  const { homeRoot, body } = await fixture();
  const preparing = decodeRecipientRecord(encodeRecipientRecord({
    state: 'preparing', generation: body.generation, home: body.home,
    revision: body.revision, updated_at: body.updated_at,
  }));
  assert.equal(preparing.status, 'preparing');
  assert.throws(() => checkRecipientHome(homeRoot, preparing.body), refusal('STATE', 'state'));
});

for (const part of ['recipient', 'generation', 'rules-directory']) {
  test(`refuses a missing or non-directory ${part}`, async () => {
    const { homeRoot, body, directories } = await fixture();
    const directory = directories[part];
    fs.renameSync(directory, `${directory}-moved`);
    assert.throws(() => checkRecipientHome(homeRoot, body), refusal('PATH', part));
    fs.writeFileSync(directory, 'private fixture content', 'utf8');
    assert.throws(() => checkRecipientHome(homeRoot, body), refusal('PATH', part));
  });

  test(`refuses a linked ${part}`, async (t) => {
    const { homeRoot, body, directories } = await fixture();
    const directory = directories[part];
    const moved = `${directory}-moved`;
    fs.renameSync(directory, moved);
    if (!createLink(t, moved, directory, 'junction')) return;
    assert.throws(() => checkRecipientHome(homeRoot, body), refusal('PATH', part));
  });
}

test('refuses changed managed rules without disclosing their contents', async () => {
  const { homeRoot, body, file } = await fixture();
  const modified = Buffer.from(RULES_BYTES);
  modified[0] ^= 1;
  fs.writeFileSync(file, modified);
  assert.throws(() => checkRecipientHome(homeRoot, body), {
    ...refusal('DIGEST', 'managed-rules'),
    message: 'The managed recipient rules do not match the recorded digest.',
  });
});

test('refuses deleted managed rules or a directory at their path', async () => {
  const { homeRoot, body, file } = await fixture();
  fs.unlinkSync(file);
  assert.throws(() => checkRecipientHome(homeRoot, body), refusal('RULES', 'managed-rules'));
  fs.mkdirSync(file);
  assert.throws(() => checkRecipientHome(homeRoot, body), refusal('RULES', 'managed-rules'));
});

test('refuses a link in place of the managed rules file even if the bytes match', async (t) => {
  const { homeRoot, body, file } = await fixture();
  const moved = `${file}.tmp`;
  fs.renameSync(file, moved);
  if (!createLink(t, moved, file, 'file')) return;
  assert.throws(() => checkRecipientHome(homeRoot, body), refusal('RULES', 'managed-rules'));
});

for (const name of ['default.rules', 'EXTRA.RULES']) {
  test(`refuses ${name} beside the managed rules`, async () => {
    const { homeRoot, body, directories } = await fixture();
    fs.writeFileSync(path.join(directories['rules-directory'], name), '# extra rules\n', 'utf8');
    assert.throws(() => checkRecipientHome(homeRoot, body), refusal('EXTRA_RULES', 'rules-directory'));
  });
}

test('refuses another .rules entry even when it is a directory', async () => {
  const { homeRoot, body, directories } = await fixture();
  fs.mkdirSync(path.join(directories['rules-directory'], 'extra.rules'));
  assert.throws(() => checkRecipientHome(homeRoot, body), refusal('EXTRA_RULES', 'rules-directory'));
});

test('accepts a stray temporary rules file and does not inspect other generation data', async () => {
  const { homeRoot, body, directories, file } = await fixture();
  fs.writeFileSync(`${file}.e08ae7f1-a0ad-45c8-8138-e770848dbf84.tmp`, 'unfinished', 'utf8');
  fs.mkdirSync(path.join(directories.generation, 'sessions'));
  fs.writeFileSync(path.join(directories.generation, 'auth.json'), 'private fixture content', 'utf8');
  assert.equal(checkRecipientHome(homeRoot, body).rules_sha256, body.rules_sha256);
});
