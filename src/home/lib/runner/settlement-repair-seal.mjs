/** Repairs a missing OW-098 7.4h receipt from the original seal bytes under the attempt gate. */
import fs from 'node:fs';
import path from 'node:path';
import { SETTLEMENT_FILE, SETTLEMENT_SEAL_FILE } from '../meta/run-settlement.mjs';
import { PUBLISH_CONFLICT, publishRunBytesOnce } from '../publish-once.mjs';
import { requireHeldAttemptGate } from './attempt-gate.mjs';
import { readValidatedSettlement } from './run-settlement-seal.mjs';

function refused(reason) {
  return Object.freeze({ outcome: 'refused', reason });
}

export function repairReceiptFromSeal(runDir, gate) {
  requireHeldAttemptGate(runDir, gate);

  let seal;
  try {
    seal = readValidatedSettlement(runDir, path.join(runDir, SETTLEMENT_SEAL_FILE));
  } catch {
    return refused('seal-invalid');
  }

  const receiptFile = path.join(runDir, SETTLEMENT_FILE);
  let receipt = null;
  try {
    if (fs.lstatSync(receiptFile, { throwIfNoEntry: false })) receipt = fs.readFileSync(receiptFile);
  } catch {
    return refused('receipt-invalid');
  }

  if (seal === null) {
    return receipt === null ? Object.freeze({ outcome: 'unsealed' }) : refused('receipt-without-seal');
  }
  if (receipt !== null) {
    return receipt.equals(seal) ? Object.freeze({ outcome: 'already_receipted' }) : refused('receipt-conflict');
  }

  try {
    const { outcome } = publishRunBytesOnce(receiptFile, seal);
    return Object.freeze({ outcome: outcome === 'published' ? 'receipted' : 'already_receipted' });
  } catch (error) {
    if (error.code !== PUBLISH_CONFLICT) throw error;
    return refused(error.cause ? 'receipt-invalid' : 'receipt-conflict');
  }
}
