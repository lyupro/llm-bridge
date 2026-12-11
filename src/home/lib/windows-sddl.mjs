/** Parses the owner, group and discretionary ACL in a Windows file descriptor. */

// Domain-relative aliases need a machine or domain SID that SDDL alone does not supply.
const SID_ALIASES = new Map(Object.entries({
  AC: 'S-1-15-2-1', AN: 'S-1-5-7', AS: 'S-1-18-1', AU: 'S-1-5-11',
  CG: 'S-1-3-1', CO: 'S-1-3-0', CY: 'S-1-5-32-569',
  ED: 'S-1-5-9', IU: 'S-1-5-4', LS: 'S-1-5-19', NS: 'S-1-5-20',
  NU: 'S-1-5-2', OW: 'S-1-3-4', PS: 'S-1-5-10', RC: 'S-1-5-12',
  SS: 'S-1-18-2', SU: 'S-1-5-6', SY: 'S-1-5-18', UD: 'S-1-5-84-0-0-0-0-0',
  WD: 'S-1-1-0', WR: 'S-1-5-33',
  LW: 'S-1-16-4096', ME: 'S-1-16-8192', MP: 'S-1-16-8448',
  HI: 'S-1-16-12288', SI: 'S-1-16-16384',
  'CREATOR OWNER': 'S-1-3-0', CREATOR_OWNER: 'S-1-3-0',
  'CREATOR GROUP': 'S-1-3-1', CREATOR_GROUP: 'S-1-3-1',
  'OWNER RIGHTS': 'S-1-3-4', OWNER_RIGHTS: 'S-1-3-4',
}));

const BUILTIN_RIDS = new Map(Object.entries({
  BA: 544, BU: 545, BG: 546, PU: 547, AO: 548, SO: 549, PO: 550, BO: 551,
  RE: 552, RU: 554, RD: 555, NO: 556, MU: 558, LU: 559, IS: 568, ER: 573,
  CD: 574, RA: 575, ES: 576, MS: 577, HA: 578, AA: 579, RM: 580, HO: 584, SH: 585,
}));

const FILE_ALL = 0x1f01ff;
const FILE_READ = 0x120089;
const FILE_WRITE = 0x120116;
const FILE_EXECUTE = 0x1200a0;
const GENERIC_RIGHTS = [
  [0x10000000, FILE_ALL], [0x80000000, FILE_READ],
  [0x40000000, FILE_WRITE], [0x20000000, FILE_EXECUTE],
];

// SDDL's directory-service and registry tokens encode numeric bits even on a file ACL.
const RIGHTS = new Map(Object.entries({
  GA: FILE_ALL, GR: FILE_READ, GW: FILE_WRITE, GX: FILE_EXECUTE,
  RC: 0x20000, SD: 0x10000, WD: 0x40000, WO: 0x80000,
  RP: 0x10, WP: 0x20, CC: 0x1, DC: 0x2, LC: 0x4, SW: 0x8, LO: 0x80, DT: 0x40, CR: 0x100,
  FA: FILE_ALL, FR: FILE_READ, FW: FILE_WRITE, FX: FILE_EXECUTE,
  KA: 0xf003f, KR: 0x20019, KW: 0x20006, KX: 0x20019,
}));

const ACE_FLAGS = new Set(['OI', 'CI', 'NP', 'IO', 'ID', 'SA', 'FA']);
const UNSUPPORTED_ACE_TYPES = new Set([
  'OA', 'OD', 'OU', 'OL', 'XA', 'XD', 'XU', 'XL', 'ZA', 'ZD', 'ZU', 'ZL',
  'AU', 'AL', 'ML', 'RA', 'SP', 'TL', 'FL',
]);

export function isWindowsSid(value) {
  if (typeof value !== 'string'
      || !/^S-1-(?:0|[1-9]\d{0,9}|0x[\da-f]{12})(?:-(?:0|[1-9]\d{0,9})){1,15}$/i.test(value)) return false;
  const [, , authority, ...subAuthorities] = value.split('-');
  const hexAuthority = authority.toLowerCase().startsWith('0x');
  return (hexAuthority ? Number(authority) > 0xffffffff : Number(authority) <= 0xffffffff)
    && subAuthorities.every((part) => Number(part) <= 0xffffffff);
}

function parseTrustee(value) {
  if (isWindowsSid(value)) return 'S-1-' + value.slice(4).toLowerCase();
  const alias = value.toUpperCase();
  if (BUILTIN_RIDS.has(alias)) return 'S-1-5-32-' + BUILTIN_RIDS.get(alias);
  return SID_ALIASES.get(alias) ?? null;
}

function parseRights(value) {
  if (/^0x[\da-f]{1,8}$/i.test(value)) {
    const mask = Number(value);
    let rights = mask & 0x0fffffff;
    for (const [generic, file] of GENERIC_RIGHTS) {
      if (mask & generic) rights |= file;
    }
    return rights;
  }
  let rights = 0;
  for (let offset = 0; offset < value.length; offset += 2) {
    const mask = RIGHTS.get(value.slice(offset, offset + 2));
    if (mask === undefined) return null;
    rights |= mask;
  }
  return rights;
}

function refusal(reason) {
  return { ok: false, reason };
}

function parseDacl(value) {
  const firstAce = value.indexOf('(');
  const flagText = firstAce === -1 ? value : value.slice(0, firstAce);
  const nullDacl = flagText.endsWith('NO_ACCESS_CONTROL');
  const controls = nullDacl ? flagText.slice(0, -'NO_ACCESS_CONTROL'.length) : flagText;
  const flags = controls.match(/AI|AR|P/g) ?? [];
  if (flags.join('') !== controls) return refusal('unknown-dacl-flag');
  if (nullDacl) return refusal(firstAce === -1 ? 'null-dacl' : 'malformed-sddl');

  const aces = [];
  const aceStart = /\(([^();]+);/y;
  let offset = firstAce === -1 ? value.length : firstAce;
  while (offset < value.length) {
    aceStart.lastIndex = offset;
    const start = aceStart.exec(value);
    if (!start) return refusal('malformed-sddl');
    const [, type] = start;
    // Callback conditions can contain nested parentheses and delimiters.
    if (UNSUPPORTED_ACE_TYPES.has(type)) return refusal('unsupported-ace-type');
    if (type !== 'A' && type !== 'D') return refusal('unknown-ace-type');

    const end = value.indexOf(')', aceStart.lastIndex);
    if (end === -1) return refusal('malformed-sddl');
    const fields = value.slice(aceStart.lastIndex, end).split(';');
    if (fields.length !== 5 || fields[2] || fields[3]) return refusal('malformed-sddl');
    const [aceFlagText, rights, , , trustee] = fields;
    const aceFlags = aceFlagText.match(/../g) ?? [];
    if (aceFlags.join('') !== aceFlagText || !aceFlags.every((flag) => ACE_FLAGS.has(flag))) {
      return refusal('unknown-ace-flag');
    }
    const accessMask = parseRights(rights);
    if (accessMask === null) return refusal('unknown-rights');
    const sid = parseTrustee(trustee);
    if (sid === null) return refusal('unknown-trustee');
    aces.push({ type, flags: aceFlags, accessMask, sid });
    offset = end + 1;
  }
  return { ok: true, flags, aces };
}

export function parseWindowsSddl(value) {
  if (typeof value !== 'string') return refusal('malformed-sddl');
  const fields = value.split(/([OGDS]):/);
  if (fields.length === 1 || fields[0] !== '') return refusal('malformed-sddl');

  const seen = new Set();
  let owner = null;
  let group = null;
  let dacl = null;
  for (let index = 1; index < fields.length; index += 2) {
    const field = fields[index];
    if (seen.has(field)) return refusal('malformed-sddl');
    seen.add(field);
    if (field === 'S') return refusal('unsupported-sacl');
    if (field === 'D') {
      dacl = parseDacl(fields[index + 1]);
      if (!dacl.ok && dacl.reason !== 'null-dacl') return dacl;
    } else {
      const sid = parseTrustee(fields[index + 1]);
      if (sid === null) return refusal('unknown-trustee');
      if (field === 'O') owner = sid;
      else group = sid;
    }
  }
  if (dacl === null) return refusal('missing-dacl');
  if (!dacl.ok) return dacl;
  return { ok: true, owner, group, dacl: { flags: dacl.flags, aces: dacl.aces } };
}
