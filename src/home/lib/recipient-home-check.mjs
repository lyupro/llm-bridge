/** Checks offline that the recorded recipient home still has only its verified managed rules. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const RULES_NAME = 'llm-bridge.rules';
const MESSAGES = {
  STATE: 'The recipient home is not ready to be checked.',
  PATH: 'A recipient home directory is missing, invalid, or unreadable.',
  RULES: 'The managed recipient rules file is missing, invalid, or unreadable.',
  DIGEST: 'The managed recipient rules do not match the recorded digest.',
  EXTRA_RULES: 'The recipient home has another rules entry.',
};

function refuse(reason, which) {
  throw Object.assign(new Error(MESSAGES[reason]), { code: `ERECIPIENTHOME_${reason}`, which });
}

function checkedStat(file, reason, which) {
  try {
    return fs.lstatSync(file);
  } catch {
    refuse(reason, which);
  }
}

export function checkRecipientHome(homeRoot, recordBody) {
  if (recordBody?.state !== 'enrolling' && recordBody?.state !== 'enrolled') refuse('STATE', 'state');

  const { generation, home, rules_sha256: recordedDigest } = recordBody;
  const generationDirectory = path.join(homeRoot, home);
  const rulesDirectory = path.join(generationDirectory, 'rules');
  // Plan_85 D14 requires checking each parent before its child, including Windows junctions.
  for (const [directory, which] of [
    [path.dirname(generationDirectory), 'recipient'],
    [generationDirectory, 'generation'],
    [rulesDirectory, 'rules-directory'],
  ]) {
    const stat = checkedStat(directory, 'PATH', which);
    if (stat.isSymbolicLink() || !stat.isDirectory()) refuse('PATH', which);
  }

  const file = path.join(rulesDirectory, RULES_NAME);
  const stat = checkedStat(file, 'RULES', 'managed-rules');
  if (stat.isSymbolicLink() || !stat.isFile()) refuse('RULES', 'managed-rules');
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch {
    refuse('RULES', 'managed-rules');
  }
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== recordedDigest) refuse('DIGEST', 'managed-rules');

  let entries;
  try {
    entries = fs.readdirSync(rulesDirectory);
  } catch {
    refuse('PATH', 'rules-directory');
  }
  // Codex loads other .rules entries even with --ignore-user-config (Plan_85 D14).
  if (entries.some((name) => name !== RULES_NAME && name.toLowerCase().endsWith('.rules'))) {
    refuse('EXTRA_RULES', 'rules-directory');
  }
  return Object.freeze({ generation, home, rules_sha256: digest });
}
