/** Reads the Codex activation section shared by the installer, hook, and consumer (Plan_85 D24). */
import { wrapperPathProblem } from './codex-host/admitted-command.mjs';
import { loadInstallRecord } from './install-owner-roots.mjs';

const SECTION_KEYS = new Set([
  'version', 'wrapperPath', 'packageEntryPath', 'packageEntrySha256', 'activationGeneration',
]);

const invalid = (reason) => Object.freeze({ state: 'invalid', reason });

export function readCodexActivation({ brandRoot }) {
  const { parsed, problem } = loadInstallRecord({ brandRoot });
  if (problem === 'missing') return Object.freeze({ state: 'absent' });
  if (problem) return invalid(problem);
  if (!Object.hasOwn(parsed, 'codexActivation')) return Object.freeze({ state: 'absent' });

  const section = parsed.codexActivation;
  if (section === null || typeof section !== 'object' || Array.isArray(section)) {
    return invalid('invalid-section');
  }
  if (section.version !== 1) return invalid('invalid-version');
  if (Object.keys(section).some((key) => !SECTION_KEYS.has(key))) return invalid('unknown-key');

  const { wrapperPath, packageEntryPath, packageEntrySha256, activationGeneration } = section;
  if (wrapperPathProblem(wrapperPath) !== null) return invalid('invalid-wrapper-path');
  if (typeof packageEntryPath !== 'string' || !/^(?:\/|[A-Za-z]:[\\/])/.test(packageEntryPath)) {
    return invalid('invalid-package-entry-path');
  }
  if (typeof packageEntrySha256 !== 'string' || !/^[0-9a-f]{64}$/.test(packageEntrySha256)) {
    return invalid('invalid-package-entry-sha256');
  }

  const fields = { wrapperPath, packageEntryPath, packageEntrySha256 };
  if (!Object.hasOwn(section, 'activationGeneration')) {
    return Object.freeze({ state: 'staged', ...fields });
  }
  if (typeof activationGeneration !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(activationGeneration)) {
    return invalid('invalid-activation-generation');
  }
  return Object.freeze({ state: 'active', ...fields, activationGeneration });
}
