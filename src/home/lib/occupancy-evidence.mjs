/** Builds and checks the raw Windows occupancy evidence record defined by OW-098 D50. */
import { sameOccupancyChain } from './occupancy-chain.mjs';
import { judgeWindowsStorage } from './occupancy-windows-judge.mjs';

const FORMAT = 'llm-bridge-occupancy-evidence';
const VERSION = 1;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
// D54: A wall-clock rollback can extend the 24-hour lifetime by at most this tolerance.
// The resulting ceiling is 24 hours and 30 seconds. Windows acceptance G may change the tolerance.
const BOOT_TOLERANCE_MS = 30_000;

const RECORD_KEYS = [
  'format', 'version', 'platform', 'root', 'account', 'chain', 'facts', 'scriptDigest', 'bootTimeMs', 'issuedAtMs',
];
const ACCOUNT_KEYS = ['username', 'homedir'];
const CHAIN_KEYS = ['path', 'dev', 'ino'];

function freezeJson(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeJson(child);
  }
  return value;
}

export function buildOccupancyEvidence({ platform, root, account, chain, facts, scriptDigest, bootTimeMs, issuedAtMs }) {
  return Object.freeze({
    format: FORMAT,
    version: VERSION,
    platform,
    root,
    account: Object.freeze({ username: account.username, homedir: account.homedir }),
    chain: Object.freeze(chain.map(({ path, dev, ino }) => Object.freeze({ path, dev, ino }))),
    facts: freezeJson(structuredClone(facts)),
    scriptDigest,
    bootTimeMs,
    issuedAtMs,
  });
}

function isRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasKeys(value, keys) {
  return isRecord(value) && Reflect.ownKeys(value).length === keys.length
    && keys.every((key) => {
      const property = Object.getOwnPropertyDescriptor(value, key);
      return property?.enumerable && Object.hasOwn(property, 'value');
    });
}

function isText(value) {
  return typeof value === 'string' && value.length > 0;
}

function hasChainSchema(chain) {
  if (!Array.isArray(chain) || chain.length === 0 || Reflect.ownKeys(chain).length !== chain.length + 1) return false;
  for (let index = 0; index < chain.length; index += 1) {
    const item = Object.getOwnPropertyDescriptor(chain, index);
    if (!item?.enumerable || !hasKeys(item.value, CHAIN_KEYS)) return false;
    if (!CHAIN_KEYS.every((key) => isText(item.value[key]))) return false;
  }
  return true;
}

function hasSchema(value) {
  if (!hasKeys(value, RECORD_KEYS)) return false;
  const { platform, root, account, chain, facts, scriptDigest, bootTimeMs, issuedAtMs } = value;
  // The Windows judge owns the wire schema and policy for the facts.
  return value.format === FORMAT && value.version === VERSION && isText(platform) && isText(root)
    && hasKeys(account, ACCOUNT_KEYS) && ACCOUNT_KEYS.every((key) => isText(account[key]))
    && hasChainSchema(chain) && isRecord(facts)
    && typeof scriptDigest === 'string' && /^[0-9a-f]{64}$/.test(scriptDigest)
    && Number.isFinite(bootTimeMs) && Number.isFinite(issuedAtMs);
}

function miss(detail) {
  return { state: 'miss', detail };
}

export function checkOccupancyEvidence(value, {
  platform, root, account, chain, scriptDigest, bootTimeMs, nowMs, judge = judgeWindowsStorage,
}) {
  try {
    if (value === undefined || value === null) return miss('missing-evidence');
    if (!hasSchema(value)) return miss('malformed-evidence');
    if (platform !== 'win32') return miss('unsupported-platform');
    if (value.platform !== platform) return miss('platform-mismatch');

    // D50 S2 requires account repair for a replaced store even when its old evidence has expired.
    // Windows paths ignore case, so another spelling of the same root must not demand that repair.
    if (!sameOccupancyChain(chain, value.chain, { platform }) || value.root.toLowerCase() !== root.toLowerCase()) {
      return { state: 'identity-changed' };
    }
    // An ancestor snapshot can qualify creation, while reusable evidence requires the store itself.
    if (chain[0].path.toLowerCase() !== root.toLowerCase()) return miss('chain-root-mismatch');
    if (value.account.username !== account.username || value.account.homedir !== account.homedir) {
      return miss('account-mismatch');
    }
    if (value.scriptDigest !== scriptDigest) return miss('script-digest-mismatch');
    if (!Number.isFinite(bootTimeMs) || Math.abs(value.bootTimeMs - bootTimeMs) > BOOT_TOLERANCE_MS) {
      return miss('boot-time-mismatch');
    }
    if (!Number.isFinite(nowMs)) return miss('invalid-clock');
    const age = nowMs - value.issuedAtMs;
    if (age < 0) return miss('issued-in-future');
    if (age > MAX_AGE_MS) return miss('expired');

    const { facts } = value;
    if (judge(facts, { requestedPath: root, chain })?.ok !== true) return miss('judge-refused');
    const serial = facts.disk?.volumeSerial;
    if (typeof serial !== 'string' || !/^[0-9a-f]{1,8}$/i.test(serial)
      || String(Number.parseInt(serial, 16)) !== chain[0].dev) {
      return miss('volume-serial-mismatch');
    }
    return { state: 'usable', facts };
  } catch {
    return miss('malformed-evidence');
  }
}
