/** Issues and durably spends a one-time launch admission under its home-scoped kernel lock. */
import { createHash, randomBytes as systemRandomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { homeArtifact } from './home-registry.mjs';
import { createHomeWriter } from './home-write.mjs';
import { acquireKernelLock, directoryDigest, kernelLockAddress, kernelLockStrategy } from './kernel-lock.mjs';
import {
  decodeLaunchAdmissionCapability, decodeLaunchAdmissionRecord, encodeLaunchAdmissionCapability,
  encodeLaunchAdmissionRecord, LAUNCH_ADMISSION_ISSUER, LAUNCH_ADMISSION_KEY_BYTES,
  LAUNCH_ADMISSION_MAX_BYTES, LAUNCH_ADMISSION_RECEIPT_OFFSET, launchAdmissionError,
  launchAdmissionRecordName, spentLaunchAdmissionReceipt,
} from './launch-admission-format.mjs';

const ARTIFACT = 'launch-admission';
const { dir: RECORD_DIRECTORY } = homeArtifact(ARTIFACT).primary;
const CREATE_RECORD = constants.O_RDWR | constants.O_CREAT | constants.O_EXCL;

const missing = () => launchAdmissionError('MISSING', 'Launch admission record is missing');
const corrupt = () => launchAdmissionError('CORRUPT', 'Corrupt launch admission record');
const writeUnconfirmed = () => launchAdmissionError('WRITE', 'Launch admission write could not be confirmed');
const readFailed = () => launchAdmissionError('READ', 'Launch admission record could not be read');
const lockFailed = () => launchAdmissionError('LOCK', 'Launch admission kernel lock failed');

function clockTime(now) {
  const time = typeof now === 'function' ? now() : now;
  if (!Number.isSafeInteger(time) || time < 0) throw new RangeError('Invalid launch admission clock time');
  return time;
}

function admissionLocation(home, key) {
  if (kernelLockStrategy() === null) {
    throw launchAdmissionError('UNSUPPORTED', 'This platform has no launch admission kernel lock');
  }
  let root;
  let homeIdentity;
  try {
    root = path.resolve(home);
    homeIdentity = directoryDigest(root);
  } catch {
    throw readFailed();
  }
  if (homeIdentity === null) throw missing();
  const name = launchAdmissionRecordName(key);
  const digest = createHash('sha256').update(`${homeIdentity}:${name}`).digest('hex');
  return {
    homeIdentity,
    file: path.join(root, RECORD_DIRECTORY, name),
    address: kernelLockAddress(ARTIFACT, digest),
    writer: createHomeWriter({ root }),
  };
}

async function withAdmissionLock(address, work) {
  let lock;
  try {
    lock = await acquireKernelLock({
      address,
      holder: { pid: process.pid },
      waitMs: 60_000,
      retryMs: 100,
      answerTimeoutMs: 100,
      parseAnswer: () => null,
      label: 'launch admission lock',
    });
  } catch {
    throw lockFailed();
  }
  if (!lock.held) throw launchAdmissionError('BUSY', 'Launch admission kernel lock is busy');
  try {
    return await work();
  } finally {
    try { await lock.release(); } catch { throw lockFailed(); }
  }
}

async function readAt(handle, length, position) {
  const bytes = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(bytes, offset, length - offset, position + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return bytes.subarray(0, offset);
}

async function readRecord(handle) {
  let stat;
  let bytes;
  try {
    stat = await handle.stat();
    if (!stat.isFile() || stat.size > LAUNCH_ADMISSION_MAX_BYTES) throw corrupt();
    bytes = await readAt(handle, stat.size + 1, 0);
  } catch (error) {
    if (error.code === 'EADMISSIONCORRUPT') throw error;
    throw readFailed();
  }
  if (bytes.length !== stat.size) throw corrupt();
  return bytes;
}

async function writeAndConfirm(handle, bytes, position, checkLength = bytes.length) {
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, position + offset);
      if (bytesWritten === 0) throw writeUnconfirmed();
      offset += bytesWritten;
    }
    await handle.sync();
    const readback = await readAt(handle, checkLength, position);
    if (!readback.equals(bytes)) throw writeUnconfirmed();
  } catch {
    throw writeUnconfirmed();
  }
}

export async function issueLaunchAdmission(home, binding, {
  now = Date.now, ttlMs, randomBytes = systemRandomBytes,
} = {}) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new RangeError('Invalid launch admission lifetime');
  const key = randomBytes(LAUNCH_ADMISSION_KEY_BYTES);
  const capability = encodeLaunchAdmissionCapability(key);
  const { address, file, homeIdentity, writer } = admissionLocation(home, key);
  const issuedAt = clockTime(now);
  const record = encodeLaunchAdmissionRecord({
    issuer: LAUNCH_ADMISSION_ISSUER, homeIdentity, issuedAt, expiresAt: issuedAt + ttlMs, binding,
  }, key);
  return withAdmissionLock(address, async () => {
    try {
      writer.assertArtifact(ARTIFACT, file);
      await writer.mkdir(ARTIFACT, path.dirname(file));
      const handle = await writer.open(ARTIFACT, file, CREATE_RECORD, 0o600);
      try {
        await writeAndConfirm(handle, record, 0, record.length + 1);
      } finally {
        await handle.close();
      }
    } catch {
      throw writeUnconfirmed();
    }
    return capability;
  });
}

function validateAdmission(record, homeIdentity, expected, now) {
  if (record.issuer !== LAUNCH_ADMISSION_ISSUER || record.homeIdentity !== homeIdentity) {
    throw launchAdmissionError('FOREIGN', 'Launch admission comes from a different issuer or home');
  }
  if (record.receipt === 'spent') throw launchAdmissionError('REPLAY', 'Launch admission has already been spent');
  if (clockTime(now) >= record.expiresAt) throw launchAdmissionError('EXPIRED', 'Launch admission has expired');
  const { binding } = record;
  if (expected != null && binding.activationGeneration !== expected.activationGeneration) {
    throw launchAdmissionError('GENERATION', 'Launch admission belongs to a different bridge activation');
  }
  if (binding.executableIdentity !== expected?.executableIdentity || binding.cwd !== expected.cwd
    || !isDeepStrictEqual(binding.argv, expected.argv)) {
    throw launchAdmissionError('BINDING', 'Launch admission does not match the invocation');
  }
}

export async function consumeLaunchAdmission(home, capability, expected, { now = Date.now } = {}) {
  const key = decodeLaunchAdmissionCapability(capability);
  const { address, file, homeIdentity, writer } = admissionLocation(home, key);
  return withAdmissionLock(address, async () => {
    let handle;
    try {
      handle = await writer.open(ARTIFACT, file, 'r+');
    } catch (error) {
      if (error.code === 'ENOENT') throw missing();
      throw readFailed();
    }
    try {
      const record = decodeLaunchAdmissionRecord(await readRecord(handle), key);
      validateAdmission(record, homeIdentity, expected, now);
      // D18: spending must survive on Windows without publishing a new directory entry.
      await writeAndConfirm(handle, spentLaunchAdmissionReceipt(), LAUNCH_ADMISSION_RECEIPT_OFFSET);
      return record.binding;
    } finally {
      try { await handle.close(); } catch { throw writeUnconfirmed(); }
    }
  });
}
