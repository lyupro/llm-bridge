/** Defines the arbitration trigger contract adopted in OW-114 D1. */
export const ARBITER_POLICIES = Object.freeze([
  Object.freeze({
    trigger: 'disagreement',
    requiresPriorRuns: true,
    requiresDifferentOption: true,
    requiredSections: Object.freeze({}),
    stance: "Earlier advice and the orchestrator's position disagree. Settle the difference using independent checks.",
  }),
  Object.freeze({
    trigger: 'irreversible',
    requiresPriorRuns: false,
    requiresDifferentOption: false,
    requiredSections: Object.freeze({}),
    stance: 'The decision is expensive to undo. Test the assumptions that make the commitment worth its cost.',
  }),
  Object.freeze({
    trigger: 'operator-request',
    requiresPriorRuns: true,
    requiresDifferentOption: false,
    requiredSections: Object.freeze({ 'Operator doubt': 'operatorDoubt' }),
    stance: 'Examine the stated doubt independently, test the weakest shared premise, and return a better option or a concrete strengthening.',
  }),
]);

export function arbiterPolicy(trigger) {
  return ARBITER_POLICIES.find((entry) => entry.trigger === trigger);
}

export function arbiterRequiredSections() {
  return [...new Set(ARBITER_POLICIES.flatMap(({ requiredSections }) => Object.keys(requiredSections)))];
}
