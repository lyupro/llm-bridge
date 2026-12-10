import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  GIT_READ_PREFLIGHT_EVIDENCE_FILE,
  GIT_READ_PREFLIGHT_EVIDENCE_VERSION,
  gitReadPreflightEvidence,
  writeGitReadPreflightEvidence,
} from '../../src/home/lib/runner/git-read-preflight-evidence.mjs';
import { withTempTree } from '../temp-tree.mjs';

const command = 'llm-bridge git-read --handshake';
const preflight = { platform: 'win32', elapsedMs: 42.5 };
const record = { version: 1, platform: 'win32', elapsed_ms: 42.5 };

for (const [enforcement, delivery] of [['observe', false], ['enforce', true]]) {
  for (const [outcome, result] of [
    ['ok', { outcome: 'ok', homeRoot: 'internal', homeId: 'internal', protocol: 1, key: 'never copied' }],
    ['skipped', { outcome: 'skipped' }],
    ['exception', new Error('an exception')],
    ['unknown', { outcome: 'unexpected', extra: 'never copied' }],
    ['unknown', undefined],
  ]) {
    test(`records ${outcome} from ${result?.outcome ?? typeof result} with enforcement set to ${enforcement}`, () => {
      assert.deepEqual(gitReadPreflightEvidence({ result, delivery, ...preflight }), { ...record, enforcement, outcome });
    });
  }

  for (const [cause, details] of [
    ['spawn-failed', {}],
    ['timeout', {}],
    ['exit-status', { expected: 0, observed: 2 }],
    ['malformed-output', { expected: null, observed: 'two\nlines' }],
    ['command-protocol-mismatch', { expected: 1, observed: false }],
    ['home-protocol-mismatch', { expected: 1 }],
    ['home-root-mismatch', { expected: 'expected-root', observed: 'other-root' }],
    ['home-id-mismatch', { expected: 'expected-id', observed: 'other-id' }],
  ]) {
    test(`preserves ${cause} as a refusal with enforcement set to ${enforcement}`, () => {
      const result = { outcome: 'refused', cause, command, stderrTail: '', ...details };
      assert.deepEqual(gitReadPreflightEvidence({ result, delivery, ...preflight }), {
        ...record, enforcement, outcome: 'refused', cause, command, stderr_tail: '', ...details,
      });
    });
  }
}

test('bounds strings and JSON-encoded comparison values to 300 characters', () => {
  const prefix = 'x'.repeat(300);
  const long = `${prefix}tail`;
  const observed = { value: long };
  const result = { outcome: 'refused', cause: long, command: long, expected: long, observed, stderrTail: long };
  assert.deepEqual(gitReadPreflightEvidence({ result, delivery: false, platform: long, elapsedMs: 0 }), {
    version: 1, enforcement: 'observe', outcome: 'refused', platform: prefix, elapsed_ms: 0,
    cause: prefix, command: prefix, expected: prefix, observed: JSON.stringify(observed).slice(0, 300),
    stderr_tail: prefix,
  });
});

test('encodes a nonfinite number and object as JSON strings', () => {
  const result = { outcome: 'refused', expected: Infinity, observed: { protocol: 99 } };
  const evidence = gitReadPreflightEvidence({ result, delivery: false, ...preflight });
  assert.equal(evidence.expected, 'null');
  assert.equal(evidence.observed, '{"protocol":99}');
});

test('omits a comparison value with no JSON representation', () => {
  const observed = {};
  observed.self = observed;
  const result = { outcome: 'refused', observed };
  assert.deepEqual(gitReadPreflightEvidence({ result, delivery: false, ...preflight }), {
    ...record, enforcement: 'observe', outcome: 'refused',
  });
});

test('writes the evidence as indented JSON with a trailing LF', () =>
  withTempTree('git-read-evidence-', (runDir) => {
    assert.equal(GIT_READ_PREFLIGHT_EVIDENCE_VERSION, 1);
    assert.equal(GIT_READ_PREFLIGHT_EVIDENCE_FILE, 'git-read-preflight.json');
    const evidence = { ...record, enforcement: 'observe', outcome: 'ok' };
    assert.deepEqual(writeGitReadPreflightEvidence(runDir, evidence), {});
    const source = fs.readFileSync(path.join(runDir, GIT_READ_PREFLIGHT_EVIDENCE_FILE), 'utf8');
    assert.deepEqual(JSON.parse(source), evidence);
    assert.equal(source, `${JSON.stringify(evidence, null, 2)}\n`);
  }));

test('a missing run directory yields a bounded warning and stays missing', () =>
  withTempTree('git-read-evidence-missing-', (root) => {
    const missing = path.join(root, 'missing');
    const { warning } = writeGitReadPreflightEvidence(missing, record);
    assert.match(warning, /git-read-preflight\.json.*ENOENT/);
    assert.doesNotMatch(warning, /[\r\n]/);
    assert.ok(warning.length <= 300);
    assert.equal(fs.existsSync(missing), false);
  }));
