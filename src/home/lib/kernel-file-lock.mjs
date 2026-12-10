/**
 * An advisory exclusive file lock taken at open time on Darwin (OW-098 D28); unverified on a
 * real Mac, so no caller may admit Darwin until that check passes.
 */
import fs from 'node:fs';

// Darwin flags from Apple's XNU bsd/sys/fcntl.h:
// https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/fcntl.h
const DARWIN_O_RDWR = 0x0002;
const DARWIN_O_NONBLOCK = 0x0004;
const DARWIN_O_EXLOCK = 0x0020;
const DARWIN_O_CREAT = 0x0200;
const LOCK_FLAGS = DARWIN_O_RDWR | DARWIN_O_NONBLOCK | DARWIN_O_EXLOCK | DARWIN_O_CREAT;

function openDarwinLock(lockPath, flags) {
  if (process.platform !== 'darwin') throw new Error('Darwin file lock requires macOS');
  return fs.openSync(lockPath, flags, 0o600);
}

function isContended(error) {
  return error?.code === 'EAGAIN' || error?.code === 'EWOULDBLOCK';
}

/**
 * D28 requires two independent opens on a stable lock file. Removing or replacing
 * the file can let another process lock a different inode at the same path.
 * The descriptor stays private. Callers must never pass it to child stdio.
 * Returns 'in-use' on contention or a release function on success.
 */
export function tryHoldFileLock(lockPath, { open = openDarwinLock, close = fs.closeSync } = {}) {
  let descriptor;
  try {
    descriptor = open(lockPath, LOCK_FLAGS);
  } catch (error) {
    if (isContended(error)) return 'in-use';
    throw error;
  }

  try {
    let probe;
    try {
      probe = open(lockPath, LOCK_FLAGS);
    } catch (error) {
      if (!isContended(error)) throw error;
    }
    if (probe !== undefined) {
      close(probe);
      throw new Error('Darwin file lock self-check failed: a second open succeeded');
    }
  } catch (error) {
    try {
      close(descriptor);
    } catch (closeError) {
      throw new AggregateError([error, closeError], 'Darwin file lock self-check and cleanup failed');
    }
    throw error;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    close(descriptor);
  };
}
