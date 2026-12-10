/** OW-098 D33 treats every present conflict entry as a rejection of the associated witness. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  readEvidenceConflict, recordEvidenceConflict,
} from '../../src/home/lib/runner/evidence-conflict.mjs';
import { withTempTree } from '../temp-tree.mjs';

const file = 'send-evidence.json';
const conflictFile = 'send-evidence.json.conflict.json';
const record = {
  version: 1,
  runId: '12345678-9abc-4def-8abc-123456789abc',
  file,
  existingSha256: 'a'.repeat(64),
  rejectedSha256: 'b'.repeat(64),
};
const canonical = `${JSON.stringify(record)}\n`;

test('conflict reader distinguishes a missing entry from an exact published record', () =>
  withTempTree('evidence-conflict-', (runDir) => {
    const input = { runDir, file };
    assert.deepEqual(readEvidenceConflict(input), { kind: 'absent' });
    assert.equal(recordEvidenceConflict({ runDir, ...record }).outcome, 'published');
    const destination = path.join(runDir, conflictFile);
    assert.equal(fs.readFileSync(destination, 'utf8'), canonical);
    assert.deepEqual(readEvidenceConflict(input), { kind: 'recorded', record });
    assert.equal(recordEvidenceConflict({ runDir, ...record }).outcome, 'existing');
    assert.equal(recordEvidenceConflict({ runDir, ...record, rejectedSha256: 'c'.repeat(64) }).outcome, 'existing');
    assert.equal(fs.readFileSync(destination, 'utf8'), canonical);
  }));

const { version, ...rest } = record;
for (const [label, contents, reason] of [
  ['truncated JSON', canonical.slice(0, -3), 'json'],
  ['reordered keys', `${JSON.stringify({ ...rest, version })}\n`, 'shape'],
  ['a different witness', `${JSON.stringify({ ...record, file: 'delivery-origin.json' })}\n`, 'shape'],
  ['a malformed digest', `${JSON.stringify({ ...record, rejectedSha256: null })}\n`, 'shape'],
]) {
  test(`conflict reader rejects ${label}`, () =>
    withTempTree('evidence-conflict-', (runDir) => {
      fs.writeFileSync(path.join(runDir, conflictFile), contents, 'utf8');
      assert.deepEqual(readEvidenceConflict({ runDir, file }), { kind: 'invalid', reason });
    }));
}
