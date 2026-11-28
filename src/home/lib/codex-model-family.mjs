/**
 * Selects versioned Codex models, separate from the Claude dispatcher pins parsed by model-family.mjs (Plan_67).
 * OW-094 D1 follows new releases by comparing versions in the live catalogue.
 */

export class CodexModelFamilyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CodexModelFamilyError';
    this.code = code;
  }
}

function compareVersions(left, right) {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index] ?? 0n;
    const b = right[index] ?? 0n;
    if (a !== b) return a > b ? 1 : -1;
  }
  return 0;
}

export function isCodexFamilyWord(family) {
  return typeof family === 'string' && /^[a-z]+$/.test(family);
}

export function selectFamilyModel(rows, family) {
  if (!isCodexFamilyWord(family)) {
    throw new CodexModelFamilyError('invalid-family', 'Codex model family must contain only lowercase ASCII letters.');
  }

  const listed = [];
  const hidden = [];
  for (const row of rows) {
    const match = /^gpt-(\d+(?:\.\d+)*)-([a-z]+)$/.exec(row.slug);
    if (!match || match[2] !== family) continue;

    // Plan_56 D2: hidden entries can explain a refusal, but only listed entries can run.
    if (row.hidden === false) {
      listed.push({ row, version: match[1].split('.').map(BigInt) });
    } else {
      hidden.push(row.slug);
    }
  }

  if (listed.length === 0) {
    const details = hidden.length ? ` Hidden members: ${hidden.join(', ')}.` : '';
    throw new CodexModelFamilyError('no-listed-member', `No listed Codex model in family ${family}.${details}`);
  }

  listed.sort((a, b) => compareVersions(b.version, a.version));
  const [newest] = listed;
  const tied = listed.filter(({ version }) => compareVersions(version, newest.version) === 0);
  if (tied.length > 1) {
    const slugs = tied.map(({ row }) => row.slug).join(', ');
    throw new CodexModelFamilyError('ambiguous-version', `Ambiguous newest version in Codex model family ${family}: ${slugs}.`);
  }
  return { row: newest.row, slug: newest.row.slug };
}
