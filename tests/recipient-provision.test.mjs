/** Verifies recipient rules provisioning, failure cleanup, and revision-checked publication. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { prepareRecipientHome } from '../src/home/lib/recipient-provision.mjs';
import {
  beginRecipientEnrollment, completeRecipientEnrollment, publishRecipientEnrolling, readRecipientRecord,
} from '../src/home/lib/recipient-store.mjs';
import { makeTempTree } from './temp-tree.mjs';

const workspaceUuid = '12345678-9abc-4def-8abc-123456789abc';
const rulesBytes = Buffer.from('# règles\r\n', 'utf8');
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const rulesFile = 'llm-bridge.rules';
const makeHome = () => makeTempTree('recipient-provision-');
const inputs = { rulesBytes, workspaceUuid };

async function seedEnrolledRecord(home) {
  const preparing = await beginRecipientEnrollment(home, { workspaceUuid });
  const { revision } = await publishRecipientEnrolling(home, {
    revision: preparing.revision, rulesSha256: digest(rulesBytes),
  });
  return completeRecipientEnrollment(home, { revision, workspaceUuid });
}

test('prepares a fresh generation with only the verified managed rules', async () => {
  const home = makeHome();
  const enrolling = await prepareRecipientHome(home, inputs, {
    async readFile(file) {
      assert.equal((await readRecipientRecord(home)).status, 'preparing');
      assert.deepEqual(fs.readdirSync(path.dirname(file)), [rulesFile]);
      return fs.promises.readFile(file);
    },
  });
  assert.equal(enrolling.generation, 1);
  assert.equal(enrolling.rules_sha256, digest(rulesBytes));
  assert.deepEqual(await readRecipientRecord(home), { status: 'enrolling', body: enrolling });

  const generation = path.join(home, enrolling.home);
  const rules = path.join(generation, 'rules');
  assert.deepEqual(fs.readdirSync(generation), ['rules']);
  assert.deepEqual(fs.readdirSync(rules), [rulesFile]);
  assert.deepEqual(fs.readFileSync(path.join(rules, rulesFile)), rulesBytes);
});

test('reuses the enrolled generation for the same workspace and preserves Codex-owned files', async () => {
  const home = makeHome();
  const first = await prepareRecipientHome(home, inputs);
  const enrolled = await completeRecipientEnrollment(home, { revision: first.revision, workspaceUuid });
  const rules = path.join(home, enrolled.home, 'rules');
  const codexRules = path.join(rules, 'default.rules');
  fs.writeFileSync(codexRules, 'Codex rules', 'utf8');

  const replacement = Buffer.from('# new packaged rules\n', 'utf8');
  const second = await prepareRecipientHome(home, { ...inputs, rulesBytes: replacement });
  assert.equal(second.generation, enrolled.generation);
  assert.deepEqual(await readRecipientRecord(home), { status: 'enrolling', body: second });
  assert.equal(second.rules_sha256, digest(replacement));
  assert.deepEqual(fs.readFileSync(path.join(rules, rulesFile)), replacement);
  assert.equal(fs.readFileSync(codexRules, 'utf8'), 'Codex rules');
  assert.deepEqual(fs.readdirSync(rules).sort(), ['default.rules', rulesFile]);
});

for (const stage of ['write', 'rename', 'read-back']) {
  test(`a ${stage} failure keeps admission closed, cleans up, and retries in a fresh generation`, async () => {
    const home = makeHome();
    const failure = new Error(`injected ${stage} failure`);
    const operations = {
      write(descriptor, bytes, write) {
        if (stage === 'write') {
          write(descriptor, bytes.subarray(0, 3));
          throw failure;
        }
        write(descriptor, bytes);
      },
      rename(temporary, file, rename) {
        assert.match(path.basename(temporary), /^llm-bridge\.rules\.[0-9a-f-]{36}\.tmp$/);
        assert.equal(path.dirname(temporary), path.dirname(file));
        assert.deepEqual(fs.readFileSync(temporary), rulesBytes);
        if (stage === 'rename') throw failure;
        rename(temporary, file);
      },
      readFile() {
        assert.equal(stage, 'read-back');
        throw failure;
      },
    };
    await assert.rejects(prepareRecipientHome(home, inputs, operations), (error) => (
      error.code === 'ERECIPIENTPROVISION' && error.cause === failure
    ));
    const interrupted = await readRecipientRecord(home);
    assert.equal(interrupted.status, 'preparing');
    assert.equal(Object.hasOwn(interrupted.body, 'rules_sha256'), false);
    const rules = path.join(home, interrupted.body.home, 'rules');
    assert.deepEqual(fs.readdirSync(rules), stage === 'read-back' ? [rulesFile] : []);

    const retry = await prepareRecipientHome(home, inputs);
    assert.equal(retry.generation, interrupted.body.generation + 1);
    assert.equal((await readRecipientRecord(home)).status, 'enrolling');
  });
}

test('refuses a mismatch in the published rules read-back', async () => {
  const home = makeHome();
  await assert.rejects(prepareRecipientHome(home, inputs, {
    readFile(file) {
      assert.deepEqual(fs.readFileSync(file), rulesBytes);
      return Buffer.from('different rules', 'utf8');
    },
  }), { code: 'ERECIPIENTRULESMISMATCH' });
  const record = await readRecipientRecord(home);
  assert.equal(record.status, 'preparing');
  assert.equal(Object.hasOwn(record.body, 'rules_sha256'), false);
  assert.deepEqual(fs.readdirSync(path.join(home, record.body.home, 'rules')), [rulesFile]);
});

test('refuses a linked rules directory before writing into the generation or the link target', async (t) => {
  const home = makeHome();
  const target = makeTempTree('recipient-provision-link-target-');
  const enrolled = await seedEnrolledRecord(home);
  const generation = path.join(home, enrolled.home);
  const rules = path.join(generation, 'rules');
  fs.mkdirSync(generation, { recursive: true });
  fs.writeFileSync(path.join(target, rulesFile), 'link target rules', 'utf8');
  try {
    fs.symlinkSync(target, rules, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (!['EACCES', 'EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
    t.skip(`Cannot create a directory link on this platform: ${error.code}`);
    return;
  }

  await assert.rejects(prepareRecipientHome(home, inputs, {
    write() { assert.fail('Rules write ran through a linked directory'); },
  }), { code: 'ERECIPIENTPATH' });
  const record = await readRecipientRecord(home);
  assert.equal(record.status, 'preparing');
  assert.equal(record.body.generation, enrolled.generation);
  assert.equal(fs.lstatSync(rules).isSymbolicLink(), true);
  assert.deepEqual(fs.readdirSync(generation), ['rules']);
  assert.deepEqual(fs.readdirSync(target), [rulesFile]);
  assert.equal(fs.readFileSync(path.join(target, rulesFile), 'utf8'), 'link target rules');
});

for (const component of ['recipient', 'generation', 'rules']) {
  test(`refuses a regular file at the ${component} directory component`, async () => {
    const home = makeHome();
    const enrolled = await seedEnrolledRecord(home);
    const generation = path.join(home, enrolled.home);
    const obstruction = {
      recipient: path.dirname(generation), generation, rules: path.join(generation, 'rules'),
    }[component];
    fs.mkdirSync(path.dirname(obstruction), { recursive: true });
    fs.writeFileSync(obstruction, 'obstruction', 'utf8');

    await assert.rejects(prepareRecipientHome(home, inputs), { code: 'ERECIPIENTPATH' });
    assert.equal((await readRecipientRecord(home)).status, 'preparing');
    assert.equal(fs.readFileSync(obstruction, 'utf8'), 'obstruction');
  });
}

test('a concurrent begin supersedes the verified preparation before it can publish enrolling', async () => {
  const home = makeHome();
  let superseding;
  await assert.rejects(prepareRecipientHome(home, inputs, {
    async readFile(file) {
      const current = await readRecipientRecord(home);
      assert.equal(current.status, 'preparing');
      assert.equal(current.body.generation, 1);
      superseding = await beginRecipientEnrollment(home, { workspaceUuid });
      assert.equal(superseding.generation, current.body.generation + 1);
      return fs.promises.readFile(file);
    },
  }), { code: 'ERECIPIENTSTALE' });
  assert.deepEqual(await readRecipientRecord(home), { status: 'preparing', body: superseding });
  assert.deepEqual(fs.readdirSync(path.join(home, 'recipient', 'codex-home-1', 'rules')), [rulesFile]);
});

test('rejects missing or empty rules bytes before beginning enrollment', async () => {
  const home = makeHome();
  for (const invalid of [undefined, Buffer.alloc(0), 'rules']) {
    await assert.rejects(prepareRecipientHome(home, { ...inputs, rulesBytes: invalid }), {
      code: 'ERECIPIENTRULESBYTES',
    });
  }
  assert.deepEqual(await readRecipientRecord(home), { status: 'missing' });
});
