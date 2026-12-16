/**
 * Declares every file the package may write into its home, each with the removal class it belongs to.
 *
 * `uninstall` removed only what the installation record listed, and until 0.6.7 said nothing about
 * the rest: `state/` fell out of its message, and every next file a feature added would have too
 * (Plan_62 D22). A registry the writers must name makes an undeclared file unwritable instead of
 * forgotten. Side files (locks, temporaries) are spelled here and nowhere else, because a purge that
 * knows the target but not its `.lock` leaves the lock behind. Image members are supplied by the
 * caller: the home image ships without `cli/`, so this module cannot read the manifest itself.
 */
import path from 'node:path';
import { LAUNCH_ADMISSION_NAME } from './launch-admission-format.mjs';
import {
  isOccupancyTreeKey, OCCUPANCY_EVIDENCE_FILE, OCCUPANCY_MARKER_FILE, occupancyRecordFile,
} from './occupancy-format.mjs';

// Plan_85 D14: each canonical generation has one managed rules file alongside Codex data.
export const RECIPIENT_HOMES_DIR = 'recipient';
const RECIPIENT_GENERATION_PATH = `${RECIPIENT_HOMES_DIR}/codex-home-[1-9][0-9]*`;
const RECIPIENT_RULES_DIRECTORIES = new RegExp(`^${RECIPIENT_GENERATION_PATH}(?:/rules)?$`);

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const LAUNCH_ADMISSIONS_DIR = 'state/admissions';
export const SANDBOX_OBSERVATIONS_DIRNAME = 'sandbox-observations';
const SANDBOX_OBSERVATIONS_DIR = `state/${SANDBOX_OBSERVATIONS_DIRNAME}`;

function isOccupancyPrimary(name) {
  const treeKey = path.posix.parse(name).name;
  // D50 ships this name with the first store release because older readers block every writer on unknown-entry.
  return name === OCCUPANCY_MARKER_FILE
    || name === OCCUPANCY_EVIDENCE_FILE
    || (isOccupancyTreeKey(treeKey) && name === occupancyRecordFile(treeKey));
}

// Plan_62 D22 requires side files to be as explicit as their owning artifacts.
const SIDE_SPELLINGS = Object.freeze({
  lock: /^(.+)\.lock$/,
  'clear-gate': /^(.+)\.lock\.clear$/,
  'atomic-temporary': new RegExp(`^(.+)\\.${UUID}\\.tmp$`),
  'dot-temporary': new RegExp(`^\\.(.+)\\.${UUID}\\.tmp$`),
  'copy-temporary': new RegExp(`^\\.(.+)\\.${UUID}\\.tmp$`),
  'pid-temporary': new RegExp(`^(.+)\\.[0-9]+\\.${UUID}\\.tmp$`),
});

const entries = [
  {
    id: 'install-image',
    removal: 'install-owned',
    consequence: "The package's code and guards; reinstall restores them.",
    primary: [],
    sides: ['copy-temporary'],
  },
  {
    id: 'install-record',
    removal: 'install-owned',
    consequence: 'The installation record is lost and uninstall can no longer identify installed files.',
    primary: ['.installed.json'],
    sides: ['lock', 'clear-gate', 'atomic-temporary'],
  },
  {
    id: 'config',
    removal: 'purge-only',
    consequence: "The operator's model and retention settings are lost.",
    primary: ['config.json'],
    sides: ['lock', 'dot-temporary'],
  },
  {
    id: 'conventions',
    removal: 'purge-only',
    consequence: "The operator's edited conventions are lost.",
    primary: ['conventions.md'],
    // Plan_65 B9: install seeds it through the planned-file copier, which publishes via a temporary.
    sides: ['copy-temporary'],
  },
  {
    id: 'host-contract',
    removal: 'purge-only',
    consequence: 'Refusal measurements are lost and collecting them again costs a paid probe of about two minutes of Claude quota.',
    primary: ['.host-contract.json'],
    sides: ['pid-temporary'],
  },
  {
    id: 'dispatcher-contract',
    removal: 'purge-only',
    consequence: 'Dispatcher contract measurements are lost and collecting them again costs a paid probe of about two minutes of Claude quota.',
    primary: ['state/dispatcher-contract.json'],
    sides: ['atomic-temporary'],
  },
  {
    id: 'dispatcher-state',
    removal: 'purge-only',
    consequence: 'A dispatcher still running loses the runner output its handback is replaced with.',
    primary: {
      dir: 'state/dispatchers',
      pattern: /^[0-9a-f]{32}\.json$/,
    },
    sides: ['lock', 'atomic-temporary'],
  },
  {
    id: 'handback-witness',
    removal: 'purge-only',
    consequence: 'Doctor forgets on which host a handback was last seen and every alarm it recorded.',
    primary: ['state/handback-witness.json'],
    sides: ['lock', 'atomic-temporary'],
  },
  {
    id: 'dispatcher-model',
    removal: 'purge-only',
    consequence: 'Doctor forgets which model each dispatcher type was last observed on and every model violation it recorded.',
    primary: ['state/dispatcher-model.json'],
    sides: ['lock', 'atomic-temporary'],
  },
  {
    id: 'runs-move-record',
    removal: 'purge-only',
    consequence: 'The package forgets that run records moved, and new runs write to the old store again while it still exists.',
    primary: ['state/runs-root.json'],
    sides: ['atomic-temporary'],
  },
  {
    id: 'recipient-record',
    removal: 'purge-only',
    consequence: 'The bridge forgets which ChatGPT workspace receives orders from a Codex window, and Codex-window launches stay refused until the operator enrolls again.',
    primary: ['state/recipient.json'],
    sides: ['lock'],
  },
  {
    id: 'launch-admission',
    removal: 'purge-only',
    consequence: 'Outstanding launch admissions become unusable when their records are purged.',
    primary: { dir: LAUNCH_ADMISSIONS_DIR, pattern: LAUNCH_ADMISSION_NAME },
    sides: [], // D18 uses only a kernel lock and an in-place receipt write.
  },
  {
    id: 'sandbox-observation',
    removal: 'purge-only',
    consequence: 'A forgotten positive requires a live sandbox probe and may show a UAC prompt.',
    primary: { dir: SANDBOX_OBSERVATIONS_DIR, pattern: /^[0-9a-f]{64}\.json$/ },
    sides: ['atomic-temporary'], // OW-134 D2 uses a kernel lock with no side file.
  },
  {
    id: 'sandbox-setup',
    rootKind: 'sandbox-setup', // OW-134 D5: paths are relative to the OS-profile sandbox setup root.
    removal: 'preserved',
    consequence: 'Losing the record costs one live sandbox check.',
    primary: { dir: '', pattern: /^[0-9a-f]{64}\.json$/ },
    sides: ['atomic-temporary'],
  },
  {
    id: 'recipient-rules',
    removal: 'purge-only',
    consequence: 'Carded Codex-window launches stay refused until the recipient home is prepared again.',
    primary: {
      pattern: new RegExp(`^${RECIPIENT_GENERATION_PATH}/rules/llm-bridge\\.rules$`),
    },
    sides: ['atomic-temporary'],
  },
  {
    id: 'host-observations',
    removal: 'purge-only',
    consequence: 'Doctor forgets which host versions sessions ran on until the next shell command in a session.',
    primary: ['state/host-observations.json'],
    sides: ['lock', 'atomic-temporary'],
  },
  {
    id: 'load-witness',
    removal: 'purge-only',
    consequence: 'Doctor forgets which sessions witnessed the rules core loading until the next session start.',
    primary: ['state/load-witness.json'],
    sides: ['lock', 'atomic-temporary'],
  },
  {
    id: 'guard-tries',
    removal: 'purge-only',
    consequence: 'Guard budgets start over.',
    primary: ['state/reply-guard-tries.json'],
    sides: [],
  },
  {
    id: 'diagnostics',
    removal: 'purge-only',
    consequence: 'This artifact holds the full hook input of the last call.',
    primary: ['state/diagnostics/order-gate.last.json', 'state/diagnostics/reply-guard.last.json'],
    sides: [],
  },
  {
    id: 'occupancy',
    rootKind: 'occupancy', // OW-098 D39: paths are relative to the OS-profile occupancy root.
    removal: 'preserved',
    consequence: 'Losing occupancy while a writer is live requires account repair (OW-098 D43).',
    primary: { dir: '', matches: isOccupancyPrimary },
    sides: ['atomic-temporary'],
  },
];

export const HOME_ARTIFACTS = Object.freeze(entries.map((entry) => Object.freeze({
  rootKind: 'brand',
  ...entry,
  primary: Array.isArray(entry.primary)
    ? Object.freeze([...entry.primary])
    : Object.freeze({
      ...entry.primary,
      ...(entry.primary.pattern && {
        pattern: Object.freeze(new RegExp(entry.primary.pattern.source, entry.primary.pattern.flags)),
      }),
    }),
  sides: Object.freeze([...entry.sides]),
})));

/**
 * Plan_77 D1: run records live in this folder of the home once they move out of ~/.claude. They are
 * operator data, not an artifact of the package: the folder is never walked or removed, and naming it
 * here keeps the resolver and the removal plan on one spelling.
 */
export const RUN_RECORDS_DIR = 'runs';

export function isRecipientRulesDirectory(relativeDirectory) {
  return relativeDirectory === RECIPIENT_HOMES_DIR || RECIPIENT_RULES_DIRECTORIES.test(relativeDirectory);
}

export const HOME_DIRECTORIES = Object.freeze([
  'state',
  'state/dispatchers',
  'state/diagnostics',
  LAUNCH_ADMISSIONS_DIR,
  SANDBOX_OBSERVATIONS_DIR,
]);

const artifactsById = new Map(HOME_ARTIFACTS.map((entry) => [entry.id, entry]));

function validRelativePath(relativePath) {
  if (typeof relativePath !== 'string' || relativePath.length === 0) return false;
  if (relativePath.includes('\\') || path.posix.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath)) {
    return false;
  }
  return !relativePath.split('/').some((segment) => (
    segment.length === 0 || segment === '.' || segment === '..'
  ));
}

function imagePathSet(imageMembers) {
  const paths = new Set();
  for (const relativePath of imageMembers ?? []) {
    if (validRelativePath(relativePath)) paths.add(relativePath);
  }
  return paths;
}

function primaryMatches(entry, relativePath) {
  if (Array.isArray(entry.primary)) return entry.primary.includes(relativePath);
  // A pattern without a fixed directory matches the whole relative path (Plan_85 D14).
  if (entry.primary.dir === undefined) return entry.primary.pattern.test(relativePath);
  const slash = relativePath.lastIndexOf('/');
  const dir = slash < 0 ? '' : relativePath.slice(0, slash);
  const name = slash < 0 ? relativePath : relativePath.slice(slash + 1);
  if (dir !== entry.primary.dir) return false;
  return entry.primary.matches ? entry.primary.matches(name) : entry.primary.pattern.test(name);
}

function sideMatches(entry, relativePath) {
  const slash = relativePath.lastIndexOf('/');
  const dir = slash < 0 ? '' : relativePath.slice(0, slash);
  const name = slash < 0 ? relativePath : relativePath.slice(slash + 1);
  for (const side of entry.sides) {
    const match = SIDE_SPELLINGS[side].exec(name);
    if (!match) continue;
    const primaryName = match[1];
    const primaryPath = dir ? `${dir}/${primaryName}` : primaryName;
    if (primaryMatches(entry, primaryPath)) return side;
  }
  return null;
}

export function classifyHomePath(relativePath, { imageMembers, rootKind = 'brand' } = {}) {
  if (!validRelativePath(relativePath)) return null;

  for (const entry of HOME_ARTIFACTS) {
    if (entry.rootKind !== rootKind || entry.id === 'install-image') continue;
    if (primaryMatches(entry, relativePath)) return { id: entry.id, role: 'primary' };
  }
  for (const entry of HOME_ARTIFACTS) {
    if (entry.rootKind !== rootKind || entry.id === 'install-image') continue;
    const role = sideMatches(entry, relativePath);
    if (role) return { id: entry.id, role };
  }

  if (rootKind !== 'brand') return null;
  const images = imagePathSet(imageMembers);
  if (images.has(relativePath)) return { id: 'install-image', role: 'primary' };
  const imageArtifact = artifactsById.get('install-image');
  const role = sideMatches({ ...imageArtifact, primary: [...images] }, relativePath);
  return role ? { id: 'install-image', role } : null;
}

export function homeArtifact(id) {
  const entry = artifactsById.get(id);
  if (!entry) throw new Error(`Unknown home artifact id: ${id}`);
  return entry;
}

export function directoryArtifact(relativeDirectory, { imageMembers } = {}) {
  if (relativeDirectory === '') return 'install-image';
  if (!validRelativePath(relativeDirectory)) return null;
  const prefix = `${relativeDirectory}/`;
  if (!HOME_DIRECTORIES.includes(relativeDirectory)
    && [...imagePathSet(imageMembers)].some((member) => member.startsWith(prefix))) {
    return 'install-image';
  }
  for (const entry of HOME_ARTIFACTS) {
    if (entry.rootKind !== 'brand') continue;
    const containsArtifact = Array.isArray(entry.primary)
      ? entry.primary.some((primary) => primary.startsWith(prefix))
      : entry.primary.dir === relativeDirectory || entry.primary.dir?.startsWith(prefix);
    if (containsArtifact) {
      return entry.id;
    }
  }
  return null;
}
