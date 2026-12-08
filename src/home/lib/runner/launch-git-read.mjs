/** Freezes the review scope and git-read grant before the paid probe so a refusal spends no quota (Plan_85 D32). */
import { inspect } from 'node:util';
import { agentRole } from '../agents.mjs';
import { isGitCommitId } from '../git-commit-id.mjs';
import { orderDiagnosticMessage } from '../order-diagnostics.mjs';
import { EXIT } from './exit-codes.mjs';
import { validateListedPaths } from './git-binding.mjs';
import { runGit } from './git-exec.mjs';
import { gitReadGrant } from './git-read-grant.mjs';
import { inheritGitReadGrant } from './git-read-inherit.mjs';
import { readReviewScope } from './review-scope.mjs';

function pinChangeset(repoRoot, changeset) {
  const historical = /^(base|commit):([\s\S]*)$/.exec(changeset);
  if (!historical) return changeset;
  const [, kind, ref] = historical;
  // D32: both reads must use the same commit even if the named ref moves between them.
  const result = runGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
  const commit = result.stdout?.trim();
  if (result.error || result.status !== 0 || !isGitCommitId(commit)) {
    const detail = result.error?.message || result.stderr?.trim() || result.signal || 'Git did not return a full commit ID';
    throw new Error(`Cannot resolve git-read review ${kind} ${inspect(ref)}: ${detail}`);
  }
  return `${kind}:${commit}`;
}

function invalidPath(lists) {
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const candidate of list) {
      try {
        validateListedPaths([candidate]);
      } catch {
        return inspect(candidate);
      }
    }
  }
  return null;
}

export function prepareGitRead({ opts, repoRoot, parentDir, resumedFrom, advisorTask, arbiterInput }) {
  // The prepare-only caller still supplies a resume name without the parent directory.
  if (parentDir === undefined && resumedFrom) return { reviewScope: null, gitReadGrant: null, parentLaunchId: null };

  let reviewScope = null;
  try {
    if (parentDir != null) {
      const { grant, parentLaunchId } = inheritGitReadGrant(parentDir);
      return { reviewScope: null, gitReadGrant: grant, parentLaunchId };
    }
    const { agent, phase } = opts;
    const review = agentRole(agent) === 'review';
    const changeset = review ? pinChangeset(repoRoot, opts.changeset) : undefined;
    if (review) reviewScope = readReviewScope(repoRoot, changeset);
    const grant = gitReadGrant({ agent, phase, changeset, reviewScope, advisorTask, arbiterInput, repoRoot });
    return { reviewScope, gitReadGrant: grant, parentLaunchId: null };
  } catch (error) {
    const message = error?.message ?? String(error);
    const failingPath = message === 'Invalid git binding field: grant.paths.list' ? invalidPath([
      reviewScope?.files, advisorTask?.paths,
      typeof advisorTask?.decisions === 'string' ? [advisorTask.decisions] : null,
      advisorTask?.scope?.missing_paths, arbiterInput?.input?.task?.paths,
    ]) : null;
    const text = [
      `Cannot prepare git-read in ${inspect(repoRoot)}${failingPath ? ` for path ${failingPath}` : ''}. ${message}`,
      orderDiagnosticMessage('run-not-created'),
    ].join('\n');
    return { refusal: { text, action: 'usage', exit: EXIT.USAGE } };
  }
}
