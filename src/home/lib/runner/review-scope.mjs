/** Reads the review scope without letting Git refresh the index. */
import { reviewScope } from './git-state.mjs';

export function readReviewScope(repoRoot, changeset) {
  // Git status can refresh the index. Suppress optional locks for the synchronous lookup so
  // Plan_85 can compute the consent payload before any launch writes.
  const optionalLocks = process.env.GIT_OPTIONAL_LOCKS;
  process.env.GIT_OPTIONAL_LOCKS = '0';
  try {
    return reviewScope(repoRoot, changeset);
  } finally {
    if (optionalLocks === undefined) delete process.env.GIT_OPTIONAL_LOCKS;
    else process.env.GIT_OPTIONAL_LOCKS = optionalLocks;
  }
}
