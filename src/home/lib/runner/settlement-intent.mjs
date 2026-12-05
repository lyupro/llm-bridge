/** OW-098 D22 publishes one immutable close intent under the gate so later closers cannot change the chosen outcome. */
import path from 'node:path';
import {
  buildSettlementIntentV1, SETTLEMENT_INTENT_FILE, settlementIntentBytes,
} from '../meta/run-settlement-intent.mjs';
import { publishRunBytesOnce } from '../publish-once.mjs';
import { requireHeldAttemptGate } from './attempt-gate.mjs';

export function publishSettlementIntent(runDir, gate, intent) {
  const runId = requireHeldAttemptGate(runDir, gate);
  if (intent?.runId !== runId) throw new Error('intent.runId does not match the recorded run ID');
  const record = buildSettlementIntentV1(intent);
  const { outcome } = publishRunBytesOnce(path.join(runDir, SETTLEMENT_INTENT_FILE), settlementIntentBytes(record));
  return { outcome };
}
