/** OW-098 D19: the destination itself arbitrates the publication race because a replacing rename would let a second writer overwrite evidence. */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { descriptorOperations, flushDirectory, ignoreFailure, writeContents } from './atomic-json.mjs';

export const PUBLISH_CONFLICT = 'EPUBLISHCONFLICT';

function existingPublication(file, bytes) {
  let existing;
  let readError;
  try {
    existing = fs.readFileSync(file);
  } catch (error) {
    readError = error;
  }
  if (existing?.equals(bytes)) return { outcome: 'existing', directoryFlushed: false };
  throw Object.assign(new Error(`Publication conflict for ${file}`, { cause: readError }), {
    code: PUBLISH_CONFLICT,
  });
}

export function publishRunBytesOnce(file, bytes, { checkDestination, mapLinkError } = {}) {
  if (!Buffer.isBuffer(bytes)) throw new TypeError('Publication bytes must be a Buffer');
  const directory = path.dirname(file);
  fs.statSync(directory);

  // OW-142 D2 lets an identical export succeed even when its parent cannot accept a new staging file.
  const existing = checkDestination?.(file);
  if (existing) return existingPublication(existing, bytes);

  let temporary;
  let descriptor;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    temporary = `${file}.${randomUUID()}.tmp`;
    try {
      descriptor = fs.openSync(temporary, 'wx');
      break;
    } catch (error) {
      // OW-098 D19: a staging collision never grants ownership of another writer's temporary.
      if (error?.code !== 'EEXIST' || attempt === 2) throw error;
    }
  }

  try {
    writeContents(descriptor, bytes);
    descriptorOperations.fsync(descriptor);
    // As in the atomic writer, never retry a close on a descriptor number that may have been reused.
    const owned = descriptor;
    descriptor = undefined;
    descriptorOperations.close(owned);

    // Project paths can contain links, so OW-142 D2 checks again after staging and after a collision.
    const contender = checkDestination?.(file);
    if (contender) return existingPublication(contender, bytes);
    try {
      fs.linkSync(temporary, file);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw mapLinkError ? mapLinkError(error) : error;
      const winner = checkDestination ? checkDestination(file) : file;
      if (!winner) throw new Error('Destination disappeared during publication.');
      return existingPublication(winner, bytes);
    }
  } finally {
    if (descriptor !== undefined) ignoreFailure(() => descriptorOperations.close(descriptor));
    ignoreFailure(() => fs.unlinkSync(temporary));
  }

  return {
    outcome: 'published',
    directoryFlushed: process.platform !== 'win32' && flushDirectory(directory, descriptorOperations),
  };
}
