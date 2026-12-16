/** Checks answer text and repository citations consistently for the OW-097 design chosen by the advise run named in `advice:`. */
import fs from 'node:fs';
import path from 'node:path';
import { createAddressFinder } from './citation-address.mjs';

export function* strings(value, field = '') {
  if (typeof value === 'string') yield { field, value };
  else if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) yield* strings(item, `${field}[${index}]`);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      yield* strings(item, field ? `${field}.${key}` : key);
    }
  }
}

function isInside(root, absolute) {
  const relative = path.relative(root, absolute);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function absoluteInRepo(root, raw) {
  const normalized = raw.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (path.posix.isAbsolute(normalized) || /^[a-z]:/i.test(normalized)) return null;
  const absolute = path.resolve(root, normalized);
  return isInside(root, absolute) ? absolute : null;
}

function readRepoEntry(root, realRoot, absolute) {
  // Plan_59 D3 requires real containment: a repository symlink cannot authorize outside evidence.
  const real = absolute === root ? realRoot : fs.realpathSync(absolute);
  if (!isInside(realRoot, real)) return null;
  const stat = fs.statSync(absolute);
  return {
    real,
    absolute,
    relative: path.relative(root, absolute).replace(/\\/g, '/'),
    isFile: stat.isFile(),
    isDirectory: stat.isDirectory(),
  };
}

export function entryInRepo(root, raw) {
  const absolute = absoluteInRepo(root, raw);
  if (absolute === null) return null;
  try {
    const result = readRepoEntry(root, fs.realpathSync(root), absolute);
    if (result === null) return null;
    const { real, ...entry } = result;
    return entry;
  } catch {
    return null;
  }
}

export function lineCount(absolute) {
  const text = fs.readFileSync(absolute, 'utf8');
  if (!text) return 0;
  const lines = text.split(/\r\n|\n|\r/);
  return lines.length - (lines.at(-1) === '' ? 1 : 0);
}

function citationProblem(file, start, end, lookup, countLines, allowed) {
  if (typeof file !== 'string' || !file) return { key: 'citation-path', values: {} };
  const entry = lookup(file);
  if (!entry?.isFile) return { key: 'citation-existing-file', values: {} };
  const count = countLines(entry);
  if (count === null) return { key: 'citation-readable-file', values: {} };
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end > count) {
    return { key: 'citation-line-range', values: { count } };
  }
  if (!allowed.some((scope) => entry.relative === scope.relative ||
    (scope.isDirectory && (!scope.relative || entry.relative.startsWith(`${scope.relative}/`))))) {
    return { key: 'citation-allowed-path', values: {} };
  }
  return null;
}

export function createCitationCheck({ repoRoot, allowedPaths, reportProblem }) {
  const root = path.resolve(repoRoot);
  let realRoot = null;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    // An unavailable root has no entries to cite.
  }
  // OW-137 keeps lookups and reads shared across all fields in one answer.
  const entries = new Map();
  const counts = new Map();
  const lookup = (raw) => {
    const absolute = absoluteInRepo(root, raw);
    if (absolute === null || realRoot === null) return null;
    if (!entries.has(absolute)) {
      try {
        entries.set(absolute, readRepoEntry(root, realRoot, absolute));
      } catch {
        entries.set(absolute, null);
      }
    }
    return entries.get(absolute);
  };
  const countLines = ({ absolute, real }) => {
    if (!counts.has(real)) {
      try {
        counts.set(real, lineCount(absolute));
      } catch {
        counts.set(real, null);
      }
    }
    return counts.get(real);
  };
  const isFile = (file) => lookup(file)?.isFile === true;
  const addressesIn = createAddressFinder(isFile);
  const allowed = allowedPaths.map(lookup).filter(Boolean);
  const locationLabel = ({ file, line_start, line_end }) =>
    `${file}:${line_start}${line_end === line_start ? '' : `-${line_end}`}`;
  const checkLocation = (field, location) => {
    const { file, line_start: start, line_end: end } = location;
    const label = locationLabel(location);
    const problem = citationProblem(file, start, end, lookup, countLines, allowed);
    if (problem) reportProblem(problem.key, { field, label, ...problem.values });
  };
  const checkAddress = (field, raw) => {
    const match = raw.match(/^(.+):(\d+)(?:-(\d+))?$/);
    if (!match) {
      reportProblem('prose-address', { field, label: raw });
      return;
    }
    // Plan_68 D7: on 2026-09-28 a time such as 00:05 failed an entire advise run.
    // Directory paths are strict claims. A bare name is a claim only if the root file exists.
    const [, file, first, last] = match;
    if (!/[\\/]/.test(file) && !isFile(file)) return;
    const start = Number(first);
    checkLocation(field, {
      file,
      line_start: start,
      line_end: last === undefined ? start : Number(last),
    });
  };
  return {
    allowFile(raw) {
      const entry = lookup(raw);
      if (entry?.isFile) allowed.push(entry);
    },
    checkProse(field, value) {
      for (const address of addressesIn(value)) checkAddress(field, address);
    },
    checkEvidence(field, evidence) {
      for (const [index, location] of evidence.entries()) checkLocation(`${field}[${index}]`, location);
    },
  };
}

// Plan_68 D6: on 2026-09-27 an advise answer cut by the schema ended in U+0000 and passed as OK.
// This is integrity, not completeness: a cut that ends on a whole character is not detectable here,
// which is why the cause — the hidden length cap — was removed from the schema instead.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const codePoint = (char) => `U+${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`;

export function checkTextIntegrity(result, reportProblem) {
  for (const { field, value } of strings(result)) {
    const control = value.match(CONTROL)?.[0];
    const surrogate = value.match(LONE_SURROGATE)?.[0];
    if (control) reportProblem('control-character', { field, codePoint: codePoint(control) });
    else if (surrogate) reportProblem('lone-surrogate', { field, codePoint: codePoint(surrogate) });
  }
}
