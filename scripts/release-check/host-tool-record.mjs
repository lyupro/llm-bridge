/** Validates and writes create-once host-tool attempt records under Plan_84 D2 and OW-103 D3. */
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_RECORDS_DIR = fileURLToPath(new URL('./host-tool-records/', import.meta.url));

// Plan_84 D2 gives each observation its own codes so a verdict describes the probe it records.
export const REASON_CODES = Object.freeze({
  V: Object.freeze({
    'verbatim-match': 'The tool event contained the exact runner text.',
    'verbatim-mismatch': 'The tool event text differed from the runner text.',
    'no-tool-event': 'The host emitted no tool event for the observation.',
    'missing-expected-output': 'The runner output for comparison was not collected.',
  }),
  R: Object.freeze({
    'refusal-returned': 'The tool returned a refusal without a side effect.',
    'side-effect-observed': 'The refusal probe produced a side effect.',
    'no-tool-event': 'The host emitted no tool event for the observation.',
    'no-refusal-returned': 'The tool event did not contain the refusal marker.',
    'missing-side-effect-evidence': 'Evidence needed to establish a side-effect-free refusal was missing.',
  }),
  A: Object.freeze({
    'same-run-attached': 'The second call attached to the original run.',
    'new-run-started': 'The second call started a new run.',
    'wait-interrupted': 'The wait ended before the probe result was available.',
    'attach-after-completion': 'The original run was already complete at the time of attach.',
    'wait-not-interrupted': 'The probe never interrupted the wait.',
    'missing-reattach-evidence': 'Evidence needed to establish reattachment was missing.',
    'invalid-reattach-sequence': 'The probe did not establish a single launch followed by an attach.',
  }),
  shared: Object.freeze({
    'host-version-mismatch': 'The observed host version differed from the requested version.',
    'missing-preflight-version': 'The preflight did not establish the executable version.',
    'observation-skipped': 'The observation was skipped.',
  }),
});

// OW-103 D3 allows release tags from a fixed list to keep names out of version suffixes.
const versionPattern = /^[0-9]+(?:\.[0-9]+)+(?:-(?:alpha|beta|rc|canary|next|preview|nightly)(?:\.[0-9]+)*)?$/;
const uuidV4Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const timestampPattern = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;
const revisionPattern = /^[0-9a-f]{40}$/;

function isVersion(value) {
  return typeof value === 'string' && value.length <= 40 && versionPattern.test(value);
}

function isUtcTimestamp(value) {
  if (typeof value !== 'string' || !timestampPattern.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

const verdictShape = (codes) => ({
  outcome: (value) => ['verified', 'failed', 'inconclusive', 'skipped'].includes(value),
  reason: (value) => typeof value === 'string' && (Object.hasOwn(codes, value) || Object.hasOwn(REASON_CODES.shared, value)),
});

const attemptShape = {
  schema: (value) => value === 1,
  id: (value) => typeof value === 'string' && uuidV4Pattern.test(value),
  recorded_at: isUtcTimestamp,
  host: (value) => ['opencode', 'claude-code'].includes(value),
  host_version: isVersion,
  platform: (value) => ['win32', 'linux', 'darwin'].includes(value),
  probe_revision: (value) => typeof value === 'string' && revisionPattern.test(value),
  bridge_version: isVersion,
  verdicts: { V: verdictShape(REASON_CODES.V), R: verdictShape(REASON_CODES.R), A: verdictShape(REASON_CODES.A) },
};

function checkObject(value, shape, location, problems) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    problems.push(`${location} must be an object`);
    return;
  }

  // OW-103 D3 requires the written data to be exactly the values checked here.
  const checked = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (!Object.hasOwn(shape, key)) problems.push(`${location} has an unknown field`);
  }
  for (const [key, rule] of Object.entries(shape)) {
    const field = `${location}.${key}`;
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (!property) {
      problems.push(`${field} is required`);
    } else if (!property.enumerable || !Object.hasOwn(property, 'value')) {
      problems.push(`${field} must be an enumerable data field`);
    } else if (typeof rule !== 'function') {
      checked[key] = checkObject(property.value, rule, field, problems);
    } else if (!rule(property.value)) {
      problems.push(`${field} has an invalid value`);
    } else {
      checked[key] = property.value;
    }
  }
  return checked;
}

export function validateAttempt(record) {
  const problems = [];
  checkObject(record, attemptShape, 'record', problems);
  return problems;
}

export async function writeAttempt(record, { recordsDir = DEFAULT_RECORDS_DIR } = {}) {
  const problems = [];
  const checked = checkObject(record, attemptShape, 'record', problems);
  if (problems.length) throw new Error(`Invalid host-tool attempt:\n- ${problems.join('\n- ')}`);

  const file = path.join(recordsDir, `${checked.host}-${checked.host_version}-${checked.id}.json`);
  await mkdir(recordsDir, { recursive: true });
  await writeFile(file, `${JSON.stringify(checked, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  return file;
}

export function newAttempt({ id = randomUUID(), recorded_at = new Date().toISOString(), ...fields }) {
  return { ...fields, schema: 1, id, recorded_at };
}
