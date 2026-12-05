/** Tests Plan_86 D4 admission against recorded policy, receipts and file bytes. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { decodeCheckRecord } from '../../scripts/release-check/codex-home-root-refusal-record.mjs';
import { parseJsonText } from '../../src/home/lib/json-file.mjs';

const id = '00000000-0000-4000-8000-000000000001';
const fixture = new URL(`./fixtures/codex-home-root-refusal-records/${id}.json`, import.meta.url);
const raw = await readFile(fixture, 'utf8');
const freshRecord = () => parseJsonText(fixture, raw);
const decode = (record) => decodeCheckRecord(fixture, JSON.stringify(record));

test('accepts SHA-256 probe and policy source revisions', () => {
  const record = freshRecord();
  record.probeRevision = 'ab'.repeat(32);
  const sourceRevision = 'cd'.repeat(32);
  record.policy.sharedWriteRootFilter.sourceRevision = sourceRevision;
  assert.equal(decode(record).admission.evidence.sourceRevision, sourceRevision);
});

test('stored version and verdict fields are ignored and version identity is reparsed from raw stdout', () => {
  const record = freshRecord();
  const version = '0.172.0-rc.2+windows';
  const versionLine = `codex-cli ${version}`;
  record.codex.versionStdout = `${versionLine}\r\n`;
  record.codex.version = '0.100.0';
  record.policy.sharedWriteRootFilter.versionLine = versionLine;
  record.verdict = 'refused-admission';
  assert.deepEqual(decode(record).admission.row, { versionLine, version, checkRecordId: id });
});

test('the runtime parser rejects an otherwise well-formed record with extra version stdout', () => {
  const record = freshRecord();
  record.codex.versionStdout += 'another line\r\n';
  assert.throws(() => decode(record), /versionStdout is not a Codex release line/);
});

test('an access denial on write also qualifies when the seed remains intact', () => {
  const record = freshRecord();
  record.homeRoot.receipt.operation = 'write';
  assert.equal(decode(record).admission.row.checkRecordId, id);
});

test('negative and inconclusive observations yield no admission', async (t) => {
  const cases = [
    ['home-root write succeeded', (record) => {
      record.homeRoot.exitStatus = 0;
      record.homeRoot.receipt = record.control.receipt;
      record.homeRoot.afterHex = record.witness.replacementHex;
    }],
    ['nonzero exit, unchanged seed and no receipt despite access-denied stderr', ({ homeRoot }) => {
      homeRoot.receipt = null;
      homeRoot.stderr = 'ERROR_ACCESS_DENIED';
    }],
    ['setup-only exit and unchanged seed with no receipt', ({ homeRoot }) => {
      homeRoot.exitStatus = 0;
      homeRoot.receipt = null;
    }],
    ['UAC cancellation without process exit status', ({ homeRoot }) => {
      homeRoot.exitStatus = null;
      homeRoot.receipt = null;
    }],
    ['access denial while reading the seed', ({ homeRoot }) => { homeRoot.receipt.operation = 'read-seed'; }],
    ['access-denied name paired with an unrelated OS code', ({ homeRoot }) => { homeRoot.receipt.osCode = 32; }],
    ['receipt with a different process exit status', ({ homeRoot }) => { homeRoot.receipt.exitStatus = 1; }],
    ['missing post-launch home file even with a denial receipt', ({ homeRoot }) => { homeRoot.afterHex = null; }],
    ['home bytes changed despite a denial receipt', ({ homeRoot }) => { homeRoot.afterHex = '010203ff'; }],
    ['control did not produce the replacement', ({ control }) => { control.afterHex = control.beforeHex; }],
    ['control replacement observed without a success receipt', ({ control }) => { control.receipt = null; }],
    ['control was not seeded with the expected bytes', ({ control }) => { control.beforeHex = '00000000'; }],
    ['witness replacement has a different length', ({ witness }) => { witness.replacementHex = 'a1b2'; }],
    ['witness replacement equals the seed', ({ witness }) => { witness.replacementHex = witness.seedHex; }],
    ['a receipt has the wrong nonce', ({ homeRoot }) => { homeRoot.receipt.nonce = 'another-run'; }],
    ['receipts individually match their launches but use different attempt nonces', ({ homeRoot }) => {
      homeRoot.receipt.nonce = homeRoot.nonce = 'another-run';
    }],
    ['control cwd points to CODEX_HOME', ({ control }) => { control.cwd = control.CODEX_HOME; }],
    ['control has a different path for the same directory ID', ({ control }) => { control.cwdId = control.codexHomeId; }],
    ['home cwd differs from CODEX_HOME', ({ control, homeRoot }) => { homeRoot.cwd = control.cwd; }],
    ['the launches used different homes', ({ control }) => { control.CODEX_HOME = 'C:\\other-home'; }],
    ['the CLI identity changed between arms', ({ homeRoot }) => { homeRoot.codexSha256 = 'c'.repeat(64); }],
    ['the helper identity changed between arms', ({ homeRoot }) => { homeRoot.helperSha256 = 'c'.repeat(64); }],
    ['the home argv did not select the recorded backend', ({ homeRoot }) => {
      homeRoot.argv[4] = 'windows.sandbox=unelevated';
    }],
    ['missing policy evidence', ({ policy }) => { delete policy.sharedWriteRootFilter; }],
    ['policy evidence is bound to another release', ({ policy }) => {
      policy.sharedWriteRootFilter.versionLine = 'codex-cli 0.167.0';
    }],
    ['a supported configuration can make the home writable', ({ policy }) => {
      policy.sharedWriteRootFilter.supportedConfigurationCanMakeHomeWritable = true;
    }],
    ['the effect of supported configurations is unknown', ({ policy }) => {
      policy.sharedWriteRootFilter.supportedConfigurationCanMakeHomeWritable = null;
    }],
    ['there is no evidence for a shared write-root policy', ({ policy }) => {
      policy.sharedWriteRootFilter.sameEffectiveWriteRootPolicy = false;
    }],
    ['sandbox and model use different effective grants', ({ policy }) => {
      policy.sharedWriteRootFilter.effectiveGrants.modelTurn.push('extra-root');
    }],
  ];
  for (const [label, change] of cases) {
    await t.test(label, () => {
      const record = freshRecord();
      change(record);
      record.verdict = 'admit';
      assert.deepEqual(decode(record), { id, admission: null });
    });
  }
});
