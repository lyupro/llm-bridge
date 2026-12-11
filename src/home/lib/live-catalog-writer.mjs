/** Computes the next live-catalog snapshot from the current snapshot. */
import { MAX_ENTRIES, SCHEMA, catalogChecksum, validLocator, validateLiveCatalogSnapshot } from './live-catalog.mjs';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function validIdentity(identity) {
  return identity === null || (typeof identity === 'string' && UUID_V4.test(identity));
}

function entriesForMutation(snapshot, locator, registrationIdentity) {
  const validated = validateLiveCatalogSnapshot(snapshot, snapshot?.generation);
  if (validated.coverage === 'unknown') throw new Error(validated.reason);
  if (!validLocator(locator)) throw new Error('Invalid project/run locator');
  if (!validIdentity(registrationIdentity)) throw new Error('Registration identity must be a lowercase UUID v4 or null');

  return (validated.entries ?? []).map((entry) => {
    // Schema 1 encodes an omitted identity the same way as null.
    if (!validIdentity(entry.registrationIdentity ?? null)) {
      throw new Error(`Catalog entry ${entry.locator} has an invalid registration identity`);
    }
    return { ...entry };
  });
}

function result(generation, entries, changed) {
  return { snapshot: { schema: SCHEMA, generation, checksum: catalogChecksum(entries), entries }, changed };
}

export function enrollEntry(snapshot, { locator, registrationIdentity }) {
  const entries = entriesForMutation(snapshot, locator, registrationIdentity);
  const existing = entries.find((entry) => entry.locator === locator);
  if (existing) {
    const storedIdentity = existing.registrationIdentity ?? null;
    if (storedIdentity !== registrationIdentity) {
      throw new Error(`Cannot enroll ${locator} with identity ${registrationIdentity}. Stored identity is ${storedIdentity}`);
    }
    return result(snapshot.generation, entries, false);
  }
  if (entries.length >= MAX_ENTRIES) throw new Error(`Catalog entry limit exceeded (maximum ${MAX_ENTRIES})`);

  entries.push({ locator, registrationIdentity });
  return result(snapshot.generation, entries, true);
}

export function withdrawEntry(snapshot, { locator, registrationIdentity }) {
  const entries = entriesForMutation(snapshot, locator, registrationIdentity);
  const index = entries.findIndex((entry) => entry.locator === locator);
  const changed = index !== -1 && (entries[index].registrationIdentity ?? null) === registrationIdentity;
  if (changed) entries.splice(index, 1);
  return result(snapshot.generation, entries, changed);
}
