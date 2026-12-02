/** Reads the home-image release list specified by Plan_86 D2. */
import { readJsonFileWithRaw } from '../json-file.mjs';

const defaultListFile = new URL('../../codex-home-root-refusal-releases.json', import.meta.url);
const releaseLinePattern = /^(codex-cli ((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?))(?:\r?\n)?$/;
const leadingZeroPrerelease = /(?:^|\.)0[0-9]+(?:\.|$)/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const listKeys = ['schema', 'releases'];
const rowKeys = ['versionLine', 'version', 'checkRecordId'];

export function parseCodexReleaseLine(stdout) {
  if (typeof stdout !== 'string') return null;
  // Plan_86 D2 uses the literal line as identity, including prerelease and build metadata.
  const match = releaseLinePattern.exec(stdout);
  if (!match) return null;
  const [, versionLine, version, prerelease] = match;
  if (prerelease && leadingZeroPrerelease.test(prerelease)) return null;
  return { versionLine, version };
}

function hasExactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isReleaseRow(row) {
  if (!hasExactKeys(row, rowKeys) || !rowKeys.every((key) => typeof row[key] === 'string' && row[key].length > 0)) {
    return false;
  }
  const line = parseCodexReleaseLine(row.versionLine);
  return line?.versionLine === row.versionLine && line.version === row.version && uuidPattern.test(row.checkRecordId);
}

function countJsonKeys(raw) {
  let count = 0;
  // Plan_86 D2 rejects duplicate keys lost during parsing. In valid JSON, only a key string precedes a colon.
  for (const [, colon] of raw.matchAll(/"(?:[^"\\]|\\.)*"(?:[ \t\r\n]*(:))?/g)) {
    if (colon) count++;
  }
  return count;
}

function unreadable(reason) {
  return { state: 'unreadable', reason };
}

export async function readReleaseList({ file = defaultListFile } = {}) {
  let raw;
  let value;
  try {
    ({ raw, value } = await readJsonFileWithRaw(file));
  } catch (error) {
    if (error.cause instanceof SyntaxError) return unreadable('invalid-json');
    return unreadable(error.code === 'ENOENT' ? 'missing-file' : 'read-failed');
  }

  if (!hasExactKeys(value, listKeys) || value.schema !== 1 || !Array.isArray(value.releases)) {
    return unreadable('invalid-list');
  }
  const { releases } = value;
  const lines = new Set();
  const recordIds = new Set();
  for (const row of releases) {
    if (!isReleaseRow(row)) return unreadable('invalid-row');
    if (lines.has(row.versionLine)) return unreadable('duplicate-version-line');
    if (recordIds.has(row.checkRecordId)) return unreadable('duplicate-check-record-id');
    lines.add(row.versionLine);
    recordIds.add(row.checkRecordId);
  }
  if (countJsonKeys(raw) !== listKeys.length + rowKeys.length * releases.length) {
    return unreadable('duplicate-key');
  }
  return { state: 'readable', releases };
}

export async function lookupRelease({ stdout, file }) {
  // Plan_86 D2 gives invalid data priority even when an earlier row matches the observed line.
  const list = await readReleaseList({ file });
  if (list.state === 'unreadable') return list;
  const line = parseCodexReleaseLine(stdout);
  const release = line && list.releases.find((row) => row.versionLine === line.versionLine);
  return release ? { state: 'listed', release } : { state: 'unlisted' };
}
