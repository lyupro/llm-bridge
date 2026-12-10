/** Validates the delivery and model evidence added by OW-098 D29. */
import { isRunId } from '../runner/run-id.mjs';
import {
  GAP_REASON, isNullableSha256, MODEL_KEYS, requireField, requireKeys, validateRequestedModel,
} from './run-settlement.mjs';

export const SETTLEMENT_VERSION_V2 = 2;
// OW-098 D33 limits witness rejection to v2 delivery. The shared gaps also govern v1 artifacts.
export const INTEGRITY_REJECTED = 'integrity_rejected';
export const DELIVERY_V2_KEYS = Object.freeze([
  'stdinSha256', 'taskBodySha256', 'bodyIncludedAndWriteCompleted', 'resumedFromRunId', 'resumeLinkReason', 'reason',
]);

function validateDelivery(delivery) {
  requireKeys(delivery, DELIVERY_V2_KEYS, 'delivery');
  const { stdinSha256, taskBodySha256, bodyIncludedAndWriteCompleted, resumedFromRunId, resumeLinkReason, reason } =
    delivery;
  requireField(isNullableSha256(stdinSha256), 'delivery.stdinSha256',
    'must be 64 lowercase hexadecimal characters or null');
  requireField(isNullableSha256(taskBodySha256), 'delivery.taskBodySha256',
    'must be 64 lowercase hexadecimal characters or null');
  requireField(bodyIncludedAndWriteCompleted === null || bodyIncludedAndWriteCompleted === true,
    'delivery.bodyIncludedAndWriteCompleted', 'must be true or null');
  requireField(bodyIncludedAndWriteCompleted === null || (stdinSha256 !== null && taskBodySha256 !== null),
    'delivery.bodyIncludedAndWriteCompleted', 'requires both hashes when true');
  requireField(stdinSha256 === null
    ? reason === GAP_REASON.not_captured || reason === GAP_REASON.not_attempted || reason === INTEGRITY_REJECTED
    : reason === null, 'delivery.reason', 'must be not_captured, not_attempted or integrity_rejected without a stdin hash and null otherwise');
  requireField(resumedFromRunId === null || isRunId(resumedFromRunId),
    'delivery.resumedFromRunId', 'must be a run ID or null');
  requireField(resumeLinkReason === null || resumeLinkReason === GAP_REASON.not_proven || resumeLinkReason === INTEGRITY_REJECTED,
    'delivery.resumeLinkReason', 'must be not_proven, integrity_rejected or null');
  requireField(resumeLinkReason === null || resumedFromRunId === null,
    'delivery.resumeLinkReason', 'requires a null resumedFromRunId when a reason is set');
}

function validateModel(model) {
  requireKeys(model, MODEL_KEYS, 'model');
  const { served, servedSource, servedReason } = model;
  requireField(served === null || (typeof served === 'string' && served.length > 0),
    'model.served', 'must be a non-empty string or null');
  requireField(served === null ? servedSource === null : typeof servedSource === 'string' && servedSource.length > 0,
    'model.servedSource', 'must be a non-empty string when a model was served and null otherwise');
  requireField(served === null ? servedReason === GAP_REASON.not_reported || servedReason === GAP_REASON.not_captured
    : servedReason === null, 'model.servedReason', 'must be not_reported or not_captured without a served model and null otherwise');
  validateRequestedModel(model);
}

export function validateSettlementEvidenceV2({ delivery, model }) {
  validateDelivery(delivery);
  validateModel(model);
}
