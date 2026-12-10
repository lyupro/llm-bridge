/** Freezes the owning worker's accepted stop as replayable OW-098 D24 settlement evidence. */
import { parseJsonText } from '../json-file.mjs';
import { GAP_REASON, isIsoTimestamp, isNullableString, requireField, requireKeys } from '../meta/run-settlement.mjs';
import {
  buildSettlementIntent, INTENT_PROOF_KIND, SETTLEMENT_INTENT_VERSION_OWNER_STOP,
} from '../meta/run-settlement-intent.mjs';
import { isRunId } from './run-id.mjs';

export function validateOperatorStop(value) {
  requireKeys(value, ['requestId', 'acceptedAt', 'kill', 'childExit'], 'operatorStop');
  const { requestId, acceptedAt, kill, childExit } = value;
  requireField(isRunId(requestId), 'operatorStop.requestId', 'must be a recorded run ID');
  requireField(isIsoTimestamp(acceptedAt), 'operatorStop.acceptedAt', 'must be an ISO timestamp');

  requireKeys(kill, ['method', 'status', 'error'], 'operatorStop.kill');
  requireField(['signal', 'kill', 'taskkill'].includes(kill.method), 'operatorStop.kill.method',
    'must be signal, kill or taskkill');
  requireField(kill.status === null || Number.isInteger(kill.status), 'operatorStop.kill.status',
    'must be an integer or null');
  requireField(isNullableString(kill.error), 'operatorStop.kill.error', 'must be a string or null');

  requireKeys(childExit, ['code', 'signal', 'observedAt'], 'operatorStop.childExit');
  requireField(childExit.code === null || Number.isInteger(childExit.code), 'operatorStop.childExit.code',
    'must be an integer or null');
  requireField(isNullableString(childExit.signal), 'operatorStop.childExit.signal', 'must be a string or null');
  requireField(isIsoTimestamp(childExit.observedAt), 'operatorStop.childExit.observedAt', 'must be an ISO timestamp');
  return true;
}

export function buildAcceptedStopIntent({ credential, operatorStop, stopFields, verdict, recoveryDecision }) {
  validateOperatorStop(operatorStop);
  const { runId, generation, role, pid, processStartedAt } = credential;
  const { meta, reply } = verdict;
  const statusPatch = { state: 'failed', status: meta.status, finished_at: meta.finished_at, ...stopFields };
  // Apply compares parsed JSON on replay, so omit optional undefined fields before the first apply too.
  const payload = parseJsonText('accepted stop payload', JSON.stringify({ verdict: meta, statusPatch }));
  return buildSettlementIntent({
    version: SETTLEMENT_INTENT_VERSION_OWNER_STOP,
    runId,
    ownerGeneration: generation,
    proof: {
      kind: INTENT_PROOF_KIND.owner_stop_observed,
      ...operatorStop,
      ownerRole: role,
      ownerPid: pid,
      ownerProcessStartedAt: processStartedAt,
      ownerGeneration: generation,
    },
    ...payload,
    close: {
      finishedAt: meta.finished_at,
      endCause: null,
      endCauseReason: GAP_REASON.not_proven,
      recoveryDecision,
      reply,
    },
  });
}
