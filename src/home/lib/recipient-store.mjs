/** Changes the recipient record in place under the bridge-wide recipient lock. */
import { randomBytes } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { homeArtifact, RECIPIENT_HOMES_DIR } from './home-registry.mjs';
import { createHomeWriter } from './home-write.mjs';
import {
  acquireKernelLock, directoryDigest, kernelLockAddress, kernelLockStrategy,
} from './kernel-lock.mjs';
import {
  decodeRecipientRecord, encodeRecipientRecord, RECIPIENT_RECORD_BYTES, recipientHomePath,
} from './recipient-record.mjs';

const ARTIFACT = 'recipient-record';
const [RECORD_PATH] = homeArtifact(ARTIFACT).primary;
// `wx` is write-only, so add read access for verification on the same handle.
const CREATE_RECORD = constants.O_RDWR | constants.O_CREAT | constants.O_EXCL;
const recordOperations = {
  write(handle, ...args) { return handle.write(...args); },
};

function recipientError(code, message) {
  return Object.assign(new Error(message), { code });
}

export async function withRecipientLock(homeRoot, action, { waitMs = 60_000 } = {}) {
  if (kernelLockStrategy() === null) {
    throw recipientError('ERECIPIENTUNSUPPORTED', 'This platform has no kernel recipient lock');
  }
  const digest = directoryDigest(homeRoot);
  if (digest === null) throw recipientError('ENOENT', 'The bridge home does not exist');
  const lock = await acquireKernelLock({
    address: kernelLockAddress('recipient', digest),
    holder: { pid: process.pid },
    waitMs,
    retryMs: 100,
    answerTimeoutMs: 100,
    parseAnswer: () => null,
    label: 'recipient lock',
  });
  if (!lock.held) throw recipientError('ERECIPIENTBUSY', 'The recipient lock is busy');
  try {
    return await action();
  } finally {
    await lock.release();
  }
}

async function readRecordBytes(homeRoot) {
  try {
    return await fs.readFile(path.join(homeRoot, RECORD_PATH));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function readRecipientRecord(homeRoot) {
  return decodeRecipientRecord(await readRecordBytes(homeRoot));
}

async function highestHomeGeneration(homeRoot) {
  let entries;
  try {
    entries = await fs.readdir(path.join(homeRoot, RECIPIENT_HOMES_DIR), { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  let highest = 0;
  for (const entry of entries) {
    const match = entry.isDirectory() && /^codex-home-([1-9][0-9]*)$/.exec(entry.name);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return highest;
}

function readableGeneration(bytes) {
  // A torn envelope may still name a home or contain a complete generation field.
  // Treat those numbers only as a lower bound for recovery, never as a valid record.
  const newline = bytes.indexOf(0x0a);
  const line = bytes.toString('utf8', 0, newline === -1 ? bytes.length : newline);
  let highest = 0;
  const generationFields = /"generation"\s*:\s*((?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)\s*[,}]/g;
  const homeFields = /"home"\s*:\s*"recipient\/codex-home-([1-9][0-9]*)"/g;
  for (const pattern of [generationFields, homeFields]) {
    for (const [, value] of line.matchAll(pattern)) {
      const generation = Number(value);
      if (Number.isInteger(generation)) highest = Math.max(highest, generation);
    }
  }
  return highest;
}

async function nextGeneration(homeRoot, current, bytes) {
  const recorded = current.status === 'corrupt' ? readableGeneration(bytes) : current.body?.generation ?? 0;
  const generation = Math.max(recorded, await highestHomeGeneration(homeRoot)) + 1;
  if (!Number.isSafeInteger(generation)) throw new RangeError('No recipient generation remains available');
  return generation;
}

async function writeRecord(homeRoot, body, previousBytes, operations = recordOperations) {
  const bytes = encodeRecipientRecord(body);
  const writer = createHomeWriter({ root: homeRoot });
  const file = path.resolve(homeRoot, RECORD_PATH);
  if (previousBytes === null) {
    writer.assertArtifact(ARTIFACT, file);
    await writer.mkdir(ARTIFACT, path.dirname(file));
  }
  // Plan_85 D8: Windows cannot flush a rename's directory entry, which could revive an old revision.
  const handle = await writer.open(ARTIFACT, file, previousBytes === null ? CREATE_RECORD : 'r+');
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesWritten } = await operations.write(handle, bytes, offset, bytes.length - offset, offset);
      if (bytesWritten === 0) throw recipientError('ERECIPIENTWRITE', 'The recipient record write made no progress');
      offset += bytesWritten;
    }
    if (previousBytes?.length > bytes.length) await handle.truncate(bytes.length);
    await handle.sync();

    const readback = Buffer.alloc(RECIPIENT_RECORD_BYTES);
    offset = 0;
    while (offset < readback.length) {
      const { bytesRead } = await handle.read(readback, offset, readback.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const decoded = decodeRecipientRecord(readback.subarray(0, offset));
    if (!isDeepStrictEqual(decoded, { status: body.state, body })) {
      throw recipientError('ERECIPIENTWRITE', 'The recipient record did not match after syncing');
    }
  } finally {
    await handle.close();
  }
}

export async function beginRecipientEnrollment(homeRoot, {
  workspaceUuid, recover = false, now = () => new Date(), randomRevision = () => randomBytes(16),
}, operations) {
  return withRecipientLock(homeRoot, async () => {
    const bytes = await readRecordBytes(homeRoot);
    const current = decodeRecipientRecord(bytes);
    if (current.status === 'unsupported') {
      throw recipientError('ERECIPIENTUNSUPPORTED', 'A newer schema wrote the recipient record');
    }
    if (current.status === 'corrupt' && !recover) {
      throw recipientError('ERECIPIENTCORRUPT', 'The recipient record is corrupt and requires recovery');
    }
    // Plan_85 D14 allocates a new generation when a previous preparation was interrupted.
    const reuseGeneration = current.status === 'enrolled' && current.body.workspace_uuid === workspaceUuid;
    const generation = reuseGeneration ? current.body.generation : await nextGeneration(homeRoot, current, bytes);
    const revision = randomRevision().toString('hex');
    if (revision === current.body?.revision) throw new Error('The recipient revision must change');
    const body = {
      state: 'preparing',
      revision,
      home: recipientHomePath(generation),
      generation,
      updated_at: now().toISOString(),
    };
    if (workspaceUuid !== undefined) body.workspace_uuid = workspaceUuid;
    await writeRecord(homeRoot, body, bytes, operations);
    return body;
  });
}

export async function publishRecipientEnrolling(homeRoot, {
  revision, rulesSha256, now = () => new Date(),
}, operations) {
  return withRecipientLock(homeRoot, async () => {
    const bytes = await readRecordBytes(homeRoot);
    const current = decodeRecipientRecord(bytes);
    if (current.status !== 'preparing' || current.body.revision !== revision) {
      throw recipientError('ERECIPIENTSTALE', 'The recipient preparation revision is stale');
    }
    const nextRevision = randomBytes(16).toString('hex');
    if (nextRevision === revision) throw new Error('The recipient revision must change');
    const body = {
      ...current.body,
      state: 'enrolling',
      revision: nextRevision,
      rules_sha256: rulesSha256,
      updated_at: now().toISOString(),
    };
    await writeRecord(homeRoot, body, bytes, operations);
    return body;
  });
}

export async function completeRecipientEnrollment(homeRoot, {
  revision, workspaceUuid, now = () => new Date(),
}, operations) {
  return withRecipientLock(homeRoot, async () => {
    const bytes = await readRecordBytes(homeRoot);
    const current = decodeRecipientRecord(bytes);
    if (current.status !== 'enrolling' || current.body.revision !== revision) {
      throw recipientError('ERECIPIENTSTALE', 'The recipient enrollment revision is stale');
    }
    if (current.body.workspace_uuid !== undefined && current.body.workspace_uuid !== workspaceUuid) {
      throw recipientError('ERECIPIENTMISMATCH', 'The recipient enrollment workspace does not match');
    }
    const timestamp = now().toISOString();
    const body = {
      ...current.body,
      state: 'enrolled',
      workspace_uuid: workspaceUuid,
      route: 'openai-builtin',
      login_method: 'chatgpt',
      enrolled_at: timestamp,
      updated_at: timestamp,
    };
    await writeRecord(homeRoot, body, bytes, operations);
    return body;
  });
}
