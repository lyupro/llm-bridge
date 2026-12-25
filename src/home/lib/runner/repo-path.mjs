/** Normalizes repository paths and derives project folder names without loading run metadata (OW-139 D1). */
import path from 'node:path';

export function normalizeRepoPath(repoPath) {
  let normalized = path.resolve(repoPath).replaceAll('\\', '/').replace(/\/$/, '');
  if (process.platform === 'win32') normalized = normalized.toLowerCase();
  return normalized;
}

/**
 * Folder name a repository gets inside codex-runs. A repo whose own folder starts with a
 * dot (~/.claude, ~/.omc) would otherwise produce a hidden run folder that plain `ls` does
 * not show and that reads as a service directory rather than a project.
 */
export const projectFolder = (repoRoot) => path.basename(repoRoot).replace(/^\.+/, '') || 'repo';
