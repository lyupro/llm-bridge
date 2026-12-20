/** OW-143 D3: classifies every Action row by whether it points at the order-next topic. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GUIDANCE_TOPICS } from '../../src/home/lib/guidance-topics.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { NEXT_ACTION_VARIANTS } from '../../src/home/lib/order-diagnostics/next-action.mjs';

// OW-143 D3 requires an explicit decision about the guidance for every new variant.
const withReference = [
  'capacity',
  'capacity-then-silence',
  'fail-result',
  'fail-scout-web-unmarked',
  'fail-build-encoding',
  'fail-build-write-refusal',
  'fail-build-write-refusal-confirmed',
  'fail-build-write-refusal-not-confirmed',
  'fail-build-write-refusal-unmeasured',
  'fail-output-limit',
  'fail-no-result',
  'grant-decision',
  'advisor-scope-result',
];

const withoutReference = [
  'limit',
  'unavailable',
  'usage',
  'restart-window',
  'pending',
  'pending-no-run',
  'run-in-progress',
  'runs-root-retired',
  'repository-detached',
  'git-dubious-ownership',
  'sandbox-dead',
  'sandbox-setup-deferred',
  'sandbox-setup-record',
  'codex-home-root',
  'runner-fault',
  'readiness-unconfirmed',
  'availability-unconfirmed',
  'dispatcher-transcript-unreadable',
];

const topic = 'order-next';
const command = `llm-bridge guidance ${topic}`;
const suffix = ` (${command})`;

test('every next-action variant is classified exactly once for order-next guidance', () => {
  assert.deepEqual([...withReference, ...withoutReference].sort(), [...NEXT_ACTION_VARIANTS].sort());
});

test('the order-next reference names an installed guidance topic', () => {
  assert.ok(Object.hasOwn(GUIDANCE_TOPICS, topic));
});

test('only classified action rows end with a single order-next reference', () => {
  for (const variant of withReference) {
    const row = orderDiagnosticMessage('next-action', { variant });
    assert.ok(row.endsWith(suffix), variant);
    assert.equal(row.split(command).length - 1, 1, variant);
    assert.doesNotMatch(row, /[\r\n]/, variant);
  }
  for (const variant of withoutReference) {
    const row = orderDiagnosticMessage('next-action', { variant });
    assert.ok(!row.includes(command), variant);
    assert.doesNotMatch(row, /[\r\n]/, variant);
  }
});
