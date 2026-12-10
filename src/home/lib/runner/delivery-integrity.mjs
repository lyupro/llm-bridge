/**
 * Publishes the attempt-local delivery integrity diagnostic of OW-098 D33 before the first seal.
 * Kept out of run-settlement-seal.mjs: that module writes run records, and the record-writer guard
 * forbids a raw append sink beside them (tests/meta/run-record-writers.test.mjs).
 */
import fs from 'node:fs';
import path from 'node:path';
import { publishRunBytesOnce } from '../publish-once.mjs';

const DELIVERY_INTEGRITY_FILE = 'delivery-integrity.json';

export function publishDeliveryDiagnostics(runDir, runId, { rejected, threadUnreadable }) {
  const messages = [];
  if (rejected.length > 0) {
    // Same facts give the same bytes, so repair from a frozen close repeats instead of conflicting.
    const record = { version: 1, runId, rejected };
    try {
      publishRunBytesOnce(path.join(runDir, DELIVERY_INTEGRITY_FILE), Buffer.from(`${JSON.stringify(record)}\n`, 'utf8'));
    } catch (error) {
      messages.push(`${DELIVERY_INTEGRITY_FILE}: ${error.message}`);
    }
  }
  if (threadUnreadable) messages.push('delivery-origin.json: frozen worker thread unreadable');
  if (messages.length > 0) {
    try {
      fs.appendFileSync(path.join(runDir, 'stderr.log'), `\nrun-codex: ${messages.join('\nrun-codex: ')}\n`, 'utf8');
    } catch {
      // D33 keeps delivery diagnostics independent of the seal.
    }
  }
}
