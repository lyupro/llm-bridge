/** Freezes the smallest git-read grant for an admitted order under Plan_85 D31. */
import { agentRole } from '../agents.mjs';
import { isGitCommitId } from '../git-commit-id.mjs';
import { validateListedPaths } from './git-binding.mjs';
import { runGit } from './git-exec.mjs';

export const GIT_READ_HISTORY_MAX = 50;

function resolveCommit(repoRoot, kind, ref) {
  // D31 pins historical review authority to a commit before a mutable ref can move.
  const result = runGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
  const commit = result.stdout?.trim();
  if (result.error || result.status !== 0 || !isGitCommitId(commit)) {
    const detail = result.error?.message || result.stderr?.trim() || result.signal
      || (result.status === 0 ? 'Git did not return a full commit ID' : `Git exited with status ${result.status}`);
    throw new Error(`Cannot resolve git-read review ${kind} ${JSON.stringify(ref)}: ${detail}`);
  }
  return commit;
}

function reviewGrant(repoRoot, changeset, files) {
  // D31 keeps an empty review scope as an explicit empty list.
  const paths = { kind: 'listed', list: validateListedPaths(files) };
  // order-options.mjs defaults a missing changeset to the literal 'uncommitted'.
  if (changeset == null || changeset === '' || changeset === 'uncommitted') {
    return { paths, operations: ['status', 'diff-head'], target: { kind: 'uncommitted' }, history: null };
  }
  if (typeof changeset === 'string' && changeset.startsWith('base:')) {
    const commit = resolveCommit(repoRoot, 'base', changeset.slice(5));
    return { paths, operations: ['diff-base'], target: { kind: 'base', commit }, history: null };
  }
  if (typeof changeset === 'string' && changeset.startsWith('commit:')) {
    const commit = resolveCommit(repoRoot, 'commit', changeset.slice(7));
    return { paths, operations: ['show'], target: { kind: 'commit', commit }, history: null };
  }
  throw new TypeError('Invalid git-read review changeset. Expected base:<branch>, commit:<sha>, or no changeset.');
}

function historyGrant(list) {
  return {
    paths: { kind: 'listed', list },
    operations: ['log', 'show'],
    target: { kind: 'none' },
    history: { maxCount: GIT_READ_HISTORY_MAX },
  };
}

export function gitReadGrant({ agent, phase, changeset, reviewScope, advisorTask, arbiterInput, repoRoot }) {
  switch (agentRole(agent)) {
    case 'review':
      return reviewGrant(repoRoot, changeset, reviewScope.files);
    case 'advisor': {
      const lists = [advisorTask.paths];
      if (typeof advisorTask.decisions === 'string') lists.push([advisorTask.decisions]);
      if (phase === 'advise') lists.push(advisorTask.scope.missing_paths);
      return historyGrant([...new Set(lists.flatMap(validateListedPaths))]);
    }
    case 'arbiter':
      return historyGrant(validateListedPaths(arbiterInput.input.task.paths));
    default:
      // D31 requires an explicit grant for scouts, so unlisted roles receive no authority.
      return null;
  }
}
