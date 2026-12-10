/**
 * OW-098 D22 publishes one immutable close intent under the gate so later closers cannot change the chosen outcome.
 * OW-098 7.4g7f1 (D24) accepts v2 so the owning worker can publish its observed stop under the same gate.
 */
import path from 'node:path';
import {
  buildSettlementIntent, SETTLEMENT_INTENT_FILE, settlementIntentBytes,
} from '../meta/run-settlement-intent.mjs';
import { publishRunBytesOnce } from '../publish-once.mjs';
import { requireHeldAttemptGate } from './attempt-gate.mjs';

export function publishSettlementIntent(runDir, gate, intent) {
  const runId = requireHeldAttemptGate(runDir, gate);
  if (intent?.runId !== runId) throw new Error('intent.runId does not match the recorded run ID');
  const record = buildSettlementIntent(intent);
  const { outcome } = publishRunBytesOnce(path.join(runDir, SETTLEMENT_INTENT_FILE), settlementIntentBytes(record));
  return { outcome };
}
