/** Checks whether a value is a full lowercase hexadecimal Git commit ID in SHA-1 or SHA-256 format. */
export function isGitCommitId(value) {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}
