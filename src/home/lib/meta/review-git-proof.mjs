/** Plan_85 D41 requires runner proof of complete Git evidence before a review can pass. */

import { answerRuleMessage } from '../answer-rules.mjs';

function boundedText(value, limit) {
  return typeof value === 'string'
    ? value.slice(0, limit).replace(/\s+/gu, ' ').trim() || 'unknown'
    : 'unknown';
}

function operationList(operations) {
  const first = operations.slice(0, 5).map((name) => boundedText(name, 32)).join(', ');
  return operations.length > 5 ? `${first} +${operations.length - 5}` : first;
}

export function reviewGitProofGap(evidence) {
  const prototype = evidence == null ? undefined : Object.getPrototypeOf(evidence);
  let cause;
  if ((prototype !== Object.prototype && prototype !== null) || evidence.version !== 1 ||
      !Array.isArray(evidence.required) || evidence.required.length === 0 || !Array.isArray(evidence.missing)) {
    cause = 'no runner evidence';
  } else if (evidence.capture_lost !== null) {
    cause = `capture lost (${boundedText(evidence.capture_lost, 80)})`;
    const unproven = evidence.missing.length ? evidence.missing : evidence.required;
    cause += `. Unproven ${operationList(unproven)}`;
  } else if (evidence.missing.length) {
    cause = `unproven ${operationList(evidence.missing)}`;
  } else if (evidence.delivery !== 'verified') {
    cause = `delivery unverified for ${operationList(evidence.required)}`;
  } else {
    return null;
  }
  return {
    key: 'git-evidence-unavailable',
    reason: answerRuleMessage('codex-review', 'git-evidence-unavailable', { cause }),
  };
}
