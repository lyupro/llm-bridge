/** Checks support for settlement marking under OW-098 D23. */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { attemptLockTarget, directoryDigest } from '../kernel-lock.mjs';
import { isAttemptGatePlatformVerified } from './attempt-gate.mjs';

const UNSUPPORTED_LINK_CODES = new Set(['EPERM', 'ENOTSUP', 'EXDEV', 'EOPNOTSUPP']);

export function settlementCapability({ runDir, platform }, {
  link = (source, target) => fs.linkSync(source, target),
} = {}) {
  if (typeof platform !== 'string' || platform === '') throw new TypeError('Expected a settlement platform');
  if (!isAttemptGatePlatformVerified(platform) || attemptLockTarget(runDir, directoryDigest(runDir), platform) === null) {
    return Object.freeze({ supported: false, reason: 'unsupported-platform' });
  }

  // D23 requires evidence from the run's own volume, where D19 publishes using a hard link.
  const source = path.join(runDir, `.settlement-probe-${randomUUID()}.tmp`);
  const target = `${source}.link`;
  let created = false;
  try {
    try {
      const descriptor = fs.openSync(source, 'wx');
      created = true;
      fs.closeSync(descriptor);
      link(source, target);
    } catch (error) {
      if (!UNSUPPORTED_LINK_CODES.has(error?.code)) throw error;
      return Object.freeze({ supported: false, reason: error.code });
    }
    fs.unlinkSync(target);
    return Object.freeze({ supported: true, reason: null });
  } finally {
    if (created) fs.unlinkSync(source);
  }
}
