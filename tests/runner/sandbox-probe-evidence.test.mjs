import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  sandboxProbeInterrupted, sandboxProbeReusable, sandboxProbeSettled,
} from '../../src/home/lib/runner/sandbox-probe-evidence.mjs';

const attempt = { form: 'flagged', status: 0, marker: true, completion: 'closed' };
const witness = { status: 'observed', exit: 0, completion: 'closed' };
const clean = { outcome: 'alive', attempts: [attempt], witness };
const withAttempt = (changes) => ({ ...clean, attempts: [{ ...attempt, ...changes }] });
const withWitness = (changes) => ({ ...clean, witness: { ...witness, ...changes } });

for (const status of ['observed', 'mismatch', 'no-python']) {
  test(`closed captures with witness status ${status} are reusable`, () => {
    const result = withWitness({ status });
    assert.equal(sandboxProbeSettled(result), true);
    assert.equal(sandboxProbeReusable(result), true);
  });
}

for (const completion of ['drained', 'timeout', 'overflow', 'failed', null, 'unknown']) {
  for (const [part, result] of [['attempt', withAttempt({ completion })], ['witness', withWitness({ completion })]]) {
    test(`${part} completion ${completion} prevents settlement and reuse`, () => {
      assert.equal(sandboxProbeSettled(result), false);
      assert.equal(sandboxProbeReusable(result), false);
      assert.equal(sandboxProbeInterrupted(result), completion !== null);
    });
  }
}

const { witness: cleanWitness, ...withoutWitness } = clean;
const { completion: attemptCompletion, ...oldAttempt } = attempt;
const { completion: witnessCompletion, ...oldWitness } = cleanWitness;

for (const [defect, result] of [
  ['non-zero attempt exit', withAttempt({ status: 1 })],
  ['null attempt exit', withAttempt({ status: null })],
  ['missing attempt exit', withAttempt({ status: undefined })],
  ['non-zero witness exit', withWitness({ exit: 1 })],
  ['null witness exit', withWitness({ exit: null })],
  ['missing witness exit', withWitness({ exit: undefined })],
  ['no marker', withAttempt({ marker: false })],
  ['missing marker', withAttempt({ marker: undefined })],
  ['control form', withAttempt({ form: 'control' })],
  ['missing witness', withoutWitness],
  ['witness timeout', withWitness({ status: 'timeout' })],
  ['witness malformed', withWitness({ status: 'malformed' })],
  ['witness skipped', withWitness({ status: 'skipped' })],
  ['unknown witness status', withWitness({ status: 'unknown' })],
  ['a second attempt', { ...clean, attempts: [attempt, attempt] }],
  ...['dead', 'inconclusive', 'skipped', 'unknown'].map((outcome) => [`outcome ${outcome}`, { ...clean, outcome }]),
]) {
  test(`${defect} prevents reuse even when every capture closed`, () => {
    assert.equal(sandboxProbeSettled(result), true);
    assert.equal(sandboxProbeReusable(result), false);
  });
}

test('interruption requires usable attempts and checks every capture that started', () => {
  for (const result of [null, {}, { attempts: [] }, { attempts: new Array(1) }, { attempts: [null] }]) {
    assert.equal(sandboxProbeInterrupted(result), true);
  }
  assert.equal(sandboxProbeInterrupted({ ...clean, attempts: [attempt, { completion: 'drained' }] }), true);
  for (const result of [clean, withoutWitness, { ...clean, witness: null }, { ...clean, attempts: [oldAttempt] }]) {
    assert.equal(sandboxProbeInterrupted(result), false);
  }
});

for (const [defect, result] of [
  ['old attempt without completion', { ...clean, attempts: [oldAttempt] }],
  ['old witness without completion', { ...clean, witness: oldWitness }],
  ['no attempts', { ...clean, attempts: [] }],
  ['missing attempt entry', { ...clean, attempts: new Array(1) }],
  ['unclosed second attempt', { ...clean, attempts: [attempt, { ...attempt, completion: 'drained' }] }],
  ['null attempt', { ...clean, attempts: [null] }],
  ['null witness', { ...clean, witness: null }],
  ['string witness', { ...clean, witness: 'closed' }],
  ['null result', null],
  ['string result', 'alive'],
  ['empty result', {}],
]) {
  test(`${defect} prevents settlement and reuse`, () => {
    assert.equal(sandboxProbeSettled(result), false);
    assert.equal(sandboxProbeReusable(result), false);
  });
}
