/** OW-143 D3 maps catalogue rules to the content emitted in each compact order topic. */

const start = (source, ...keys) => keys.map((key) => [key, { start: source }]);
const next = (source, ...keys) => keys.map((key) => [key, { next: source }]);
const rules = (view, ...keys) => keys.map((key) => [key, { [view]: `order-rule:${key}` }]);

// Keep entries as a list so a second placement for the same key cannot silently overwrite the first.
export const ORDER_RULE_VIEWS = [
  ...start('fragment:call', 'task-file-path', 'dispatcher-call-shape',
    'dispatcher-task-file-help', 'dispatcher-call-refusal'),
  ...start('fragment:header', 'order-header-label-shape', 'unknown-header-label',
    'duplicate-order-label', 'order-value-placeholder', 'task-body-required', 'header-blank-line', 'changeset-value'),
  ...start('order-header-labels', 'agent-accepted-labels', 'required-order-labels'),
  ...start('fragment:shell-safety', 'header-shell-safety'),
  ...start('fragment:repository', 'repository-path', 'repository-source'),
  ...rules('start', 'header-metadata-placement', 'effort-value', 'run-slug', 'run-phase-required',
    'decisions-path', 'advice-retired-root'),
  ...start('fragment:scout', 'scout-questions', 'question-kind-marker'),
  ...start('fragment:build-boundary', 'build-existing-scope-required', 'scope-pattern-shape',
    'scope-pattern-match', 'scope-pattern-refusal'),
  ...start('fragment:build-mcp', 'mcp-names'),
  ...start('fragment:build-advice', 'advice-value-shape', 'build-advice-required'),
  ...start('fragment:verify', 'verify-line'),
  ...start('fragment:options', 'advisor-task-options'),
  ...start('fragment:paths', 'advisor-task-paths'),
  ...start('fragment:advisor-phases', 'advisor-advise-continuation', 'advise-scope-run-required'),
  ...start('fragment:advisor-inputs', 'advisor-task-arbiter-input'),
  ...start('fragment:arbiter', 'arbiter-task-shape', 'arbiter-prior-run'),
  ['grant-value-shape', { start: 'fragment:grant', next: 'fragment:grant' }],
  ['grant-label-exclusive', { start: 'fragment:grant', next: 'fragment:grant' }],
  ...next('fragment:order-identity', 'order-id-owner', 'repeat-task-grant-required', 'order-launch-exclusive'),
  ...next('fragment:grant-actions', 'ready-grant-line', 'grant-last-run-hint'),
  ...next('fragment:continue', 'continuation-grant-usable', 'advisor-scope-continuation'),
  ...next('fragment:retry', 'retry-grant-usable', 'retry-pass-identity'),
  ...next('fragment:resume', 'resume-grant-usable', 'resume-pass-identity', 'resume-task-body'),
  ...rules('next', 'writing-run-exclusive'),
  ['agent-call-model', { reference: 'The Agent tool envelope and installed model are outside the order text.' }],
  ['agent-call-teammate', { reference: 'Subagent and teammate fields belong to the Agent tool envelope.' }],
  ['dispatcher-call-summary', { reference: 'The installed dispatcher owns its description. The author uses the label table.' }],
];

export function indexOrderRuleViews(catalogue, entries) {
  const index = new Map();
  for (const [key, placement] of entries) {
    if (!Object.hasOwn(catalogue, key)) throw new Error(`unknown order rule in views: ${key}`);
    if (index.has(key)) throw new Error(`duplicate order rule in views: ${key}`);
    const fields = Object.keys(placement);
    if (!fields.length ||
        fields.some((field) => !['start', 'next', 'reference'].includes(field) ||
          typeof placement[field] !== 'string' || !placement[field].trim()) ||
        (Object.hasOwn(placement, 'reference') && fields.length !== 1)) {
      throw new Error(`invalid view placement for order rule: ${key}`);
    }
    index.set(key, placement);
  }
  for (const key of Object.keys(catalogue)) {
    if (!index.has(key)) throw new Error(`missing order rule in views: ${key}`);
  }
  return index;
}

export function checkOrderRuleView(index, view, emitted) {
  const expected = new Set();
  for (const [key, placement] of index) {
    const source = placement[view];
    if (source && emitted.get(source) !== 1) {
      throw new Error(`order rule "${key}" must be emitted once via "${source}" in ${view}`);
    }
    if (source) expected.add(source);
  }
  for (const name of emitted.keys()) {
    if (/^(?:order-rules?:|fragment:|order-header-labels$)/.test(name) && !expected.has(name)) {
      throw new Error(`unindexed rule content "${name}" in ${view}`);
    }
  }
}
