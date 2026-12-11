/** Shares published settlement validation between the project row and runs show (OW-098 D35). */
import path from 'node:path';
import { parseSettlementBytes, SETTLEMENT_FILE } from '../meta/run-settlement.mjs';
import { readValidatedSettlement, SETTLEMENT_INTEGRITY } from './run-settlement-seal.mjs';

export function readPublishedSettlement(runDir, names) {
  const file = path.join(runDir, SETTLEMENT_FILE);
  let bytes;
  try {
    bytes = readValidatedSettlement(runDir, file, names);
  } catch (error) {
    if (error.code !== SETTLEMENT_INTEGRITY) throw error;
    return Object.freeze({ kind: 'invalid', reason: error.message });
  }

  if (bytes === null) return Object.freeze({ kind: 'absent' });
  return Object.freeze({ kind: 'valid', bytes, record: parseSettlementBytes(bytes) });
}
