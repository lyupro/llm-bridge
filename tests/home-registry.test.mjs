/** Verifies the Plan_62 D22 home artifact allowlist and its declared side-file spellings. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { inspectHome } from '../cli/home-inspection.mjs';
import {
  classifyHomePath,
  directoryArtifact,
  HOME_ARTIFACTS,
  HOME_DIRECTORIES,
  homeArtifact,
  RECIPIENT_HOMES_DIR,
} from '../src/home/lib/home-registry.mjs';
import { launchAdmissionRecordName } from '../src/home/lib/launch-admission-format.mjs';
import { OCCUPANCY_EVIDENCE_FILE, OCCUPANCY_MARKER_FILE, occupancyRecordFile } from '../src/home/lib/occupancy-format.mjs';
import { makeTempTree } from './temp-tree.mjs';

const SIDE_NAMES = ['lock', 'clear-gate', 'atomic-temporary', 'dot-temporary', 'copy-temporary', 'pid-temporary'];

function samples(entry) {
  if (entry.id === 'install-image') return ['image/hooks/guard.mjs'];
  if (entry.id === 'launch-admission') return [`${entry.primary.dir}/${launchAdmissionRecordName(Buffer.alloc(32))}`];
  if (entry.id === 'sandbox-observation') return [`${entry.primary.dir}/${'a'.repeat(64)}.json`];
  if (entry.id === 'sandbox-setup') return [`${'b'.repeat(64)}.json`];
  if (entry.id === 'recipient-rules') {
    return [1, 12].map((generation) => `recipient/codex-home-${generation}/rules/llm-bridge.rules`);
  }
  if (entry.id === 'occupancy') return [OCCUPANCY_MARKER_FILE, OCCUPANCY_EVIDENCE_FILE, occupancyRecordFile('a'.repeat(64))];
  if (Array.isArray(entry.primary)) return entry.primary;
  return [`${entry.primary.dir}/${'a'.repeat(32)}.json`];
}

function sidePath(primaryPath, side) {
  const directory = path.posix.dirname(primaryPath);
  const name = path.posix.basename(primaryPath);
  const uuid = randomUUID();
  let sideName;
  if (side === 'lock') sideName = `${name}.lock`;
  if (side === 'clear-gate') sideName = `${name}.lock.clear`;
  if (side === 'atomic-temporary') sideName = `${name}.${uuid}.tmp`;
  if (side === 'dot-temporary' || side === 'copy-temporary') sideName = `.${name}.${uuid}.tmp`;
  if (side === 'pid-temporary') sideName = `${name}.42.${uuid}.tmp`;
  return directory === '.' ? sideName : `${directory}/${sideName}`;
}

test('each artifact and declared side spelling classifies to its owner', () => {
  for (const entry of HOME_ARTIFACTS) {
    for (const primary of samples(entry)) {
      const options = {
        rootKind: entry.rootKind,
        imageMembers: entry.id === 'install-image' ? [primary] : undefined,
      };
      assert.deepEqual(classifyHomePath(primary, options), { id: entry.id, role: 'primary' });

      for (const side of entry.sides) {
        const spelling = sidePath(primary, side);
        assert.deepEqual(
          classifyHomePath(spelling, options),
          { id: entry.id, role: side },
          `${entry.id} ${side}`,
        );
      }
      for (const side of SIDE_NAMES.filter((candidate) => (
        !entry.sides.includes(candidate)
        && !(['dot-temporary', 'copy-temporary'].includes(candidate)
          && entry.sides.some((declared) => ['dot-temporary', 'copy-temporary'].includes(declared)))
      ))) {
        assert.equal(classifyHomePath(sidePath(primary, side), options), null, `${entry.id} must reject ${side}`);
      }
    }
  }
});

test('occupancy names and their atomic temporaries belong only to the preserved occupancy root', () => {
  const artifact = homeArtifact('occupancy');
  assert.equal(artifact.rootKind, 'occupancy');
  assert.equal(artifact.removal, 'preserved');
  assert.match(artifact.consequence, /writer is live requires account repair.*OW-098 D43/);
  assert.deepEqual(artifact.sides, ['atomic-temporary']);
  const options = { rootKind: artifact.rootKind };
  for (const primary of samples(artifact)) {
    assert.equal(classifyHomePath(primary), null);
    assert.equal(classifyHomePath(sidePath(primary, 'atomic-temporary')), null);
    assert.equal(classifyHomePath(`nested/${primary}`, options), null);
    assert.equal(classifyHomePath(`${primary}\n`, options), null);
  }
  for (const key of ['a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64)]) {
    assert.equal(classifyHomePath(`${key}.json`, options), null);
  }
  assert.equal(classifyHomePath('config.json', { ...options, imageMembers: ['config.json'] }), null);
  assert.equal(directoryArtifact('state/occupancy'), null);
});

test('install image paths only classify when supplied by the caller', () => {
  const member = 'image/cli/runner.mjs';
  const imageMembers = [member];
  assert.equal(classifyHomePath(member), null);
  assert.deepEqual(classifyHomePath(member, { imageMembers }), { id: 'install-image', role: 'primary' });
  assert.deepEqual(
    classifyHomePath(sidePath(member, 'copy-temporary'), { imageMembers }),
    { id: 'install-image', role: 'copy-temporary' },
  );
});

test('the lifecycle lock is declared under the install record artifact', () => {
  assert.deepEqual(classifyHomePath('.installed.json.lock'), { id: 'install-record', role: 'lock' });
  assert.deepEqual(classifyHomePath('.installed.json.lock.clear'), { id: 'install-record', role: 'clear-gate' });
  assert.deepEqual(
    classifyHomePath(sidePath('.installed.json', 'atomic-temporary')),
    { id: 'install-record', role: 'atomic-temporary' },
  );
  assert.deepEqual(homeArtifact('install-record').sides, ['lock', 'clear-gate', 'atomic-temporary']);
});

test('dispatcher family and unsafe relative paths reject near misses', () => {
  const invalidDispatchers = [
    `${'a'.repeat(31)}.json`,
    `${'a'.repeat(33)}.json`,
    `${'A'.repeat(32)}.json`,
    'x.json',
  ];
  for (const name of invalidDispatchers) {
    assert.equal(classifyHomePath(`state/dispatchers/${name}`), null);
  }

  for (const invalid of [
    '',
    '..',
    'state/../config.json',
    './config.json',
    'state//config.json',
    '/tmp/config.json',
    path.win32.resolve('C:\\outside\\config.json'),
    'state\\config.json',
  ]) {
    assert.equal(classifyHomePath(invalid), null, invalid);
  }

  for (const uuid of [
    '00000000-0000-1000-8000-000000000000',
    'abcdefab-cdef-4abc-8abc-abcdefabcdef'.toUpperCase(),
  ]) {
    assert.equal(classifyHomePath(`.config.json.${uuid}.tmp`), null, uuid);
  }
});

test('the recipient record and its lock are declared for purge only', () => {
  assert.deepEqual(classifyHomePath('state/recipient.json'), { id: 'recipient-record', role: 'primary' });
  assert.deepEqual(classifyHomePath('state/recipient.json.lock'), { id: 'recipient-record', role: 'lock' });
  assert.equal(homeArtifact('recipient-record').removal, 'purge-only');
  assert.deepEqual(homeArtifact('recipient-record').sides, ['lock']);
  assert.equal(directoryArtifact('recipient'), null);
});

test('purge discovers admission records and leaves unrelated names alone', () => {
  const root = makeTempTree('home-registry-admission-');
  const directory = 'state/admissions';
  const name = launchAdmissionRecordName(Buffer.alloc(32));
  const relative = `${directory}/${name}`;
  const unrelated = `${directory}/unrelated.bin`;
  fs.mkdirSync(path.join(root, directory), { recursive: true });
  fs.writeFileSync(path.join(root, relative), '');
  fs.writeFileSync(path.join(root, unrelated), '');

  assert.deepEqual(classifyHomePath(relative), { id: 'launch-admission', role: 'primary' });
  assert.equal(classifyHomePath(unrelated), null);
  assert.equal(classifyHomePath(`${relative}\n`), null);
  assert.equal(classifyHomePath(`${relative}.lock`), null);
  assert.equal(directoryArtifact(directory), 'launch-admission');
  const inspection = inspectHome(root);
  assert.deepEqual(inspection.files, [{ relative, id: 'launch-admission', role: 'primary', removal: 'purge-only' }]);
  assert.deepEqual(inspection.unknown, [{ relative: unrelated, kind: 'file' }]);
});

test('sandbox observations declare only purgeable setup records and atomic temporaries', () => {
  const directory = 'state/sandbox-observations';
  const artifact = homeArtifact('sandbox-observation');
  const [relative] = samples(artifact);
  assert.equal(artifact.removal, 'purge-only');
  assert.deepEqual(artifact.sides, ['atomic-temporary']);
  assert.equal(directoryArtifact(directory), artifact.id);
  for (const name of [
    `${'a'.repeat(63)}.json`,
    `${'a'.repeat(65)}.json`,
    `${'A'.repeat(64)}.json`,
    `${path.posix.basename(relative)}\n`,
    `${path.posix.basename(relative)}.lock`,
  ]) {
    assert.equal(classifyHomePath(`${directory}/${name}`), null, name);
  }
});

test('shared sandbox setup spellings belong only to the account root', () => {
  const artifact = homeArtifact('sandbox-setup');
  const [primary] = samples(artifact);
  const side = sidePath(primary, 'atomic-temporary');
  const options = { rootKind: 'sandbox-setup', imageMembers: ['image.mjs'] };
  assert.equal(artifact.removal, 'preserved');
  assert.deepEqual(artifact.sides, ['atomic-temporary']);
  assert.equal(classifyHomePath(primary), null);
  assert.equal(classifyHomePath(side), null);
  assert.equal(classifyHomePath(`state/sandbox-setup/${primary}`), null);
  assert.equal(directoryArtifact('state/sandbox-setup'), null);
  for (const invalid of [primary.toUpperCase(), `${'b'.repeat(63)}.json`, `${'b'.repeat(65)}.json`,
    `${primary}\n`, `nested/${primary}`, `nested/${side}`, 'config.json', 'image.mjs']) {
    assert.equal(classifyHomePath(invalid, options), null, invalid);
  }
});

test('only the managed rules and their atomic temporaries belong to recipient generations', () => {
  const artifact = homeArtifact('recipient-rules');
  assert.equal(artifact.removal, 'purge-only');
  assert.deepEqual(artifact.sides, ['atomic-temporary']);

  assert.equal(classifyHomePath(RECIPIENT_HOMES_DIR), null);
  for (const relativePath of [
    'recipient/codex-home-0/rules/llm-bridge.rules',
    'recipient/codex-home-01/rules/llm-bridge.rules',
    'recipient/codex-home-1/llm-bridge.rules',
    'recipient/codex-home-1/rules/default.rules',
    'recipient/codex-home-1/rules/nested/llm-bridge.rules',
    'recipient/codex-home-12/config.toml',
    'recipient/codex-home-12/auth.json',
    'recipient/codex-home-12/sessions/session.jsonl',
  ]) {
    assert.equal(classifyHomePath(relativePath), null, relativePath);
    assert.equal(classifyHomePath(sidePath(relativePath, 'atomic-temporary')), null, relativePath);
  }
  const backslashPath = 'recipient\\codex-home-1\\rules\\llm-bridge.rules';
  assert.equal(classifyHomePath(backslashPath), null);
  assert.equal(classifyHomePath(`${backslashPath}.${randomUUID()}.tmp`), null);
});

test('home inspection walks only the rules chain of recipient generations', () => {
  // Plan_85 D14 (pass 3e1b): purge must reach the managed rules file but never walk Codex data.
  const root = process.cwd();
  const generation = path.join(root, RECIPIENT_HOMES_DIR, 'codex-home-1');
  const children = new Map([
    [root, [RECIPIENT_HOMES_DIR]],
    [path.join(root, RECIPIENT_HOMES_DIR), ['codex-home-1', 'codex-home-01']],
    [generation, ['rules', 'sessions']],
  ]);
  const walked = [];
  const inspection = inspectHome(root, {
    readdir(absolutePath) {
      walked.push(absolutePath);
      return children.get(absolutePath) ?? [];
    },
    lstat: () => ({ isSymbolicLink: () => false, isFile: () => false, isDirectory: () => true }),
  });

  assert.deepEqual(walked, [
    root, path.join(root, RECIPIENT_HOMES_DIR), generation, path.join(generation, 'rules'),
  ]);
  assert.deepEqual(inspection.unknown, [
    { relative: `${RECIPIENT_HOMES_DIR}/codex-home-01`, kind: 'directory' },
    { relative: `${RECIPIENT_HOMES_DIR}/codex-home-1/sessions`, kind: 'directory' },
  ]);
});

test('registry metadata is complete and no declared paths overlap', () => {
  assert.deepEqual(HOME_DIRECTORIES, [
    'state', 'state/dispatchers', 'state/diagnostics', 'state/admissions', 'state/sandbox-observations',
  ]);
  assert.equal(Object.isFrozen(HOME_ARTIFACTS), true);
  assert.equal(Object.isFrozen(HOME_DIRECTORIES), true);
  const removalClasses = new Set(['install-owned', 'purge-only', 'protected', 'preserved']);
  const accountRoots = new Set(['occupancy', 'sandbox-setup']);
  const claims = new Map();

  for (const entry of HOME_ARTIFACTS) {
    assert.equal(entry.rootKind, accountRoots.has(entry.id) ? entry.id : 'brand');
    assert.ok(removalClasses.has(entry.removal), entry.id);
    assert.match(entry.consequence, /^[^.!?]+[.!?]$/, entry.id);
    assert.equal(Object.isFrozen(entry), true);
    for (const primary of samples(entry)) {
      const paths = [primary, ...entry.sides.map((side) => sidePath(primary, side))];
      for (const relativePath of paths) {
        const claim = `${entry.rootKind}:${relativePath}`;
        assert.equal(claims.has(claim), false, `duplicate path claim: ${claim}`);
        claims.set(claim, entry.id);
      }
    }
    assert.equal(homeArtifact(entry.id), entry);
  }

  assert.throws(() => homeArtifact('unknown-artifact'), /Unknown home artifact id/);
});

test('home root belongs to the install image', () => {
  assert.equal(directoryArtifact(''), 'install-image');
});

test('an image ancestor belongs to the install image', () => {
  assert.equal(directoryArtifact('image', { imageMembers: ['image/hooks/guard.mjs'] }), 'install-image');
});

test('declared home directories use their first fixed artifact even with image members', () => {
  assert.equal(directoryArtifact('state', { imageMembers: ['state/image.mjs'] }), 'dispatcher-contract');
});

test('a family directory belongs to its artifact', () => {
  assert.equal(directoryArtifact('state/dispatchers'), 'dispatcher-state');
});

test('an unknown folder has no artifact', () => {
  assert.equal(directoryArtifact('unknown'), null);
});

test('unsafe folders have no artifact', () => {
  assert.equal(directoryArtifact('../image', { imageMembers: ['image/hooks/guard.mjs'] }), null);
});

test('file names and partial folder names are not artifact directories', () => {
  assert.equal(directoryArtifact('config.json'), null);
  assert.equal(directoryArtifact('state/dispatch'), null);
  assert.equal(directoryArtifact('imag', { imageMembers: ['image/hooks/guard.mjs'] }), null);
});
