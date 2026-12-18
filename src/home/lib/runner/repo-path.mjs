/** Normalizes repository paths without loading run metadata (OW-139 D1). */
import path from 'node:path';

export function normalizeRepoPath(repoPath) {
  let normalized = path.resolve(repoPath).replaceAll('\\', '/').replace(/\/$/, '');
  if (process.platform === 'win32') normalized = normalized.toLowerCase();
  return normalized;
}
