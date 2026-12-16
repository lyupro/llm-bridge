/** Publishes and verifies occupancy records against a single-use storage qualification under the set lock (OW-098 D46). */
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { writeHomeJsonAtomic } from './atomic-json.mjs';
import { resolveOccupancyRoot } from './brand-home.mjs';
import { readJsonFile } from './json-file.mjs';
import { occupancyChainSnapshot, sameOccupancyChain } from './occupancy-chain.mjs';
import { checkOccupancyQualificationAge, claimOccupancyQualification } from './occupancy-qualification.mjs';
import { withOccupancySetLock } from './occupancy-set-lock.mjs';
import { readOccupancyStore } from './occupancy-store.mjs';
import { createOccupancyWriter } from './occupancy-writer.mjs';

function readPublications(decision) {
  if (decision === null || typeof decision !== 'object' || decision.ok !== true) {
    throw new TypeError('Expected an occupancy mutation refusal or a list of publications');
  }
  const { publications } = decision;
  if (!Array.isArray(publications)) throw new TypeError('Expected a list of occupancy publications');

  const entries = [];
  for (const publication of publications) {
    if (publication === null || typeof publication !== 'object' || !Object.hasOwn(publication, 'record')) {
      throw new TypeError('Expected an occupancy publication with a file and record');
    }
    const { file, record } = publication;
    if (typeof file !== 'string' || !file || file === '.' || file === '..' || /[\\/:\0]/.test(file)) {
      throw new TypeError('Expected an occupancy publication filename inside the store root');
    }
    entries.push({ file, record });
  }
  return entries;
}

async function chainMatches(root, chain, options) {
  const snapshot = await occupancyChainSnapshot(root, options);
  return snapshot.ok && sameOccupancyChain(snapshot.chain, chain, options);
}

async function publishRecord({ file, record }, { root, platform, lstat, qualification, now, writer, published }) {
  const target = path.join(root, file);
  const { chain } = qualification;
  let detail = 'chain-before-publication';
  const identityChanged = () => ({ ok: false, reason: 'storage-identity-changed', detail, published });
  try {
    if (!await chainMatches(root, chain, { platform, lstat })) return identityChanged();

    detail = 'directory-before-publication';
    const directory = await fs.open(root, 'r');
    try {
      const before = await directory.stat({ bigint: true });
      const [leaf] = chain;
      if (String(before.dev) !== leaf.dev || String(before.ino) !== leaf.ino) return identityChanged();

      detail = 'publication';
      // D51 requires the qualification to still be fresh after the awaited storage checks.
      const age = checkOccupancyQualificationAge(qualification, { now });
      if (!age.ok) return age;
      writeHomeJsonAtomic(writer, 'occupancy', target, record, { parent: 'existing' });
      published.push(file);

      detail = 'chain-after-publication';
      if (!await chainMatches(root, chain, { platform, lstat })) return identityChanged();

      detail = 'directory-after-publication';
      const held = await directory.stat({ bigint: true });
      const current = await lstat(root, { bigint: true });
      if (held.dev !== current.dev || held.ino !== current.ino) return identityChanged();

      detail = 'read-back';
      const observed = await readJsonFile(target);
      if (!isDeepStrictEqual(observed, record)) return identityChanged();
      detail = 'directory-close';
      return null;
    } finally {
      await directory.close();
    }
  } catch {
    return identityChanged();
  }
}

export async function applyOccupancyMutation(qualification, decide, {
  root = resolveOccupancyRoot(), platform = process.platform, lstat = fs.lstat, now,
  withSetLock = withOccupancySetLock, writer, verify,
} = {}) {
  const claim = claimOccupancyQualification(qualification);
  if (!claim.ok) return claim;

  const windows = platform === 'win32';
  const canonicalRoot = typeof root === 'string' && root.length > 0
    ? (windows ? path.win32 : path.posix).resolve(root)
    : null;
  const rootMatches = windows
    ? canonicalRoot?.toLowerCase() === qualification.root.toLowerCase()
    : canonicalRoot === qualification.root;
  if (platform !== qualification.platform || !rootMatches) {
    return { ok: false, reason: 'storage-unverified', detail: 'qualification-root' };
  }

  const lock = await withSetLock(async () => {
    const store = await readOccupancyStore({ root: canonicalRoot });
    const decision = decide(store);
    if (decision?.ok === false && typeof decision === 'object') return decision;
    const publications = readPublications(decision);
    if (qualification.files && publications.some(({ file }) => !qualification.files.includes(file))) {
      return { ok: false, reason: 'storage-unverified', detail: 'qualification-scope' };
    }

    const published = [];
    const publicationWriter = writer === undefined ? createOccupancyWriter({ root: canonicalRoot }) : writer;
    for (const publication of publications) {
      const age = checkOccupancyQualificationAge(qualification, { now });
      if (!age.ok) return age;

      const refusal = await publishRecord(publication, {
        root: canonicalRoot, platform, lstat, qualification, now, writer: publicationWriter, published,
      });
      if (refusal) return refusal;
    }
    if (verify !== undefined && published.length > 0) {
      const observed = await readOccupancyStore({ root: canonicalRoot });
      if (!await verify(observed)) {
        return { ok: false, reason: 'storage-identity-changed', detail: 'set-verification', published };
      }
    }
    return { ok: true, published };
  }, { root: canonicalRoot, platform });
  return lock.held ? lock.value : lock;
}
