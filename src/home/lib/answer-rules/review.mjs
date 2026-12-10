/** Defines the OW-120 review answer rule once so its prompt and judge use the same policy. */
export const RULES = Object.freeze({
  'git-evidence-unavailable': Object.freeze({
    phases: Object.freeze(['default']),
    when: 'always',
    rule: 'Base review evidence on successful `git-read` calls without `--paths` for every operation required by the frozen grant '
      + '(`status` and `diff-head` for uncommitted changes, `diff-base` for a base comparison, and `show` of the pinned commit for a commit review).',
    message: ({ cause }) => `git-evidence-unavailable: ${cause}`,
    data: Object.freeze(['cause']),
  }),
});
