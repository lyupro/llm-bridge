/** Exercises the record evidence and closure precedence required by OW-098 D16. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readRecordFact } from '../../src/home/lib/meta/record-fact.mjs';
import { classifyLegacyRun, LIFECYCLE, OUTCOME_REASON } from '../../src/home/lib/meta/run-classification.mjs';
import { RECORDED_STATUS_NAMES } from '../../src/home/lib/runner/recorded-statuses.mjs';
import { makeTempTree, removeTempTree } from '../temp-tree.mjs';

test('reads frozen record facts for each file condition', (t) => {
  const root = makeTempTree('record-fact-');
  t.after(() => removeTempTree(root));

  fs.mkdirSync(path.join(root, 'directory.json'));
  fs.writeFileSync(path.join(root, 'broken.json'), '{broken', 'utf8');
  fs.writeFileSync(path.join(root, 'array.json'), '[]', 'utf8');
  fs.writeFileSync(path.join(root, 'null.json'), 'null', 'utf8');
  fs.writeFileSync(path.join(root, 'number.json'), '42', 'utf8');
  fs.writeFileSync(path.join(root, 'object.json'), '{"state":"finished"}', 'utf8');
  fs.writeFileSync(path.join(root, 'bom.json'), '\ufeff{"state":"running"}', 'utf8');

  const cases = [
    ['missing.json', { kind: 'absent' }],
    [path.join('object.json', 'missing.json'), { kind: 'absent' }],
    ['directory.json', { kind: 'unreadable' }],
    ['broken.json', { kind: 'invalid' }],
    ['array.json', { kind: 'invalid' }],
    ['null.json', { kind: 'invalid' }],
    ['number.json', { kind: 'invalid' }],
    ['object.json', { kind: 'present', value: { state: 'finished' } }],
    ['bom.json', { kind: 'present', value: { state: 'running' } }],
  ];
  for (const [file, expected] of cases) {
    const fact = readRecordFact(path.join(root, file));
    assert.deepEqual(fact, expected, file);
    assert.ok(Object.isFrozen(fact), file);
  }
});

const present = (value) => Object.freeze({ kind: 'present', value: Object.freeze(value) });
const absent = Object.freeze({ kind: 'absent' });
const unreadable = Object.freeze({ kind: 'unreadable' });
const invalid = Object.freeze({ kind: 'invalid' });

test('applies legacy lifecycle and outcome rules in evidence order', async (t) => {
  const [recordedOutcome, differentOutcome] = RECORDED_STATUS_NAMES;
  const finished = present({ state: 'finished' });
  const running = present({ state: 'running' });
  const closedMeta = present({ status: recordedOutcome, finished_at: '2026-11-28T20:20:00Z' });
  const liveOwner = { state: 'running' };
  const finishedLiveness = { state: 'finished' };
  const cases = [
    // Label, status fact, meta fact, liveness, lifecycle, outcome, reason.
    ['absent status takes priority over live ownership', absent, closedMeta, liveOwner,
      'indeterminate', null, 'absent'],
    ['unreadable status takes priority over closed meta', unreadable, closedMeta, finishedLiveness,
      'indeterminate', null, 'unreadable'],
    ['invalid status takes priority over absent meta', invalid, absent, null,
      'indeterminate', null, 'invalid'],
    ['live owner with finished-looking meta', running, closedMeta, liveOwner,
      'in_flight', null, 'not_terminal'],
    ['live ownership takes priority over recorded finish', finished, closedMeta, liveOwner,
      'in_flight', null, 'not_terminal'],
    ['recorded finish establishes closure without a liveness judgment', finished, present({ status: recordedOutcome }), null,
      'terminal', recordedOutcome, null],
    ['finished liveness and a non-blank finish time establish closure', running, closedMeta, finishedLiveness,
      'terminal', recordedOutcome, null],
    ['unverified owner despite finished-looking meta', running, closedMeta, { state: 'unverified' },
      'indeterminate', null, 'closure_unproven'],
    ['abandoned owner despite finished-looking meta', running, closedMeta, { state: 'abandoned' },
      'indeterminate', null, 'closure_unproven'],
    ['unknown recorded state', present({ state: 'unknown' }), closedMeta, { state: 'unknown' },
      'indeterminate', null, 'closure_unproven'],
    ['missing liveness judgment despite finished-looking meta', running, closedMeta, null,
      'indeterminate', null, 'closure_unproven'],
    ['finished liveness without readable meta', running, unreadable, finishedLiveness,
      'indeterminate', null, 'closure_unproven'],
    ['finished liveness without a finish time', running, present({ status: recordedOutcome }), finishedLiveness,
      'indeterminate', null, 'closure_unproven'],
    ['finished liveness with a blank finish time', running, present({ finished_at: ' \t' }), finishedLiveness,
      'indeterminate', null, 'closure_unproven'],
    ['finished liveness with a non-string finish time', running, present({ finished_at: 42 }), finishedLiveness,
      'indeterminate', null, 'closure_unproven'],
    ['recorded finish without meta even with a recorded outcome', present({ state: 'finished', status: recordedOutcome }), absent, null,
      'terminal', null, 'absent'],
    ['recorded finish with unreadable meta', finished, unreadable, null,
      'terminal', null, 'unreadable'],
    ['recorded finish with invalid meta', finished, invalid, null,
      'terminal', null, 'invalid'],
    ['meta without a recorded outcome', finished, present({}), null,
      'terminal', null, 'unrecognized'],
    ['inexact meta outcome takes priority over disagreement', present({ state: 'finished', status: recordedOutcome }),
      present({ status: ` ${recordedOutcome} ` }), null, 'terminal', null, 'unrecognized'],
    ['meta and status disagree', present({ state: 'finished', status: differentOutcome }), closedMeta, null,
      'terminal', null, 'conflict'],
    ['explicit null status disagrees with a recognized meta outcome', present({ state: 'finished', status: null }), closedMeta, null,
      'terminal', null, 'conflict'],
  ];

  for (const [label, statusFact, metaFact, liveness, lifecycle, outcome, outcomeReason] of cases) {
    await t.test(label, () => {
      const classification = classifyLegacyRun({ statusFact, metaFact, liveness });
      assert.deepEqual(classification, { evidence: 'legacy', lifecycle, outcome, outcomeReason, endCause: null });
      assert.ok(Object.isFrozen(classification));
    });
  }
});

test('round-trips every exact recorded status as a legacy outcome', () => {
  for (const outcome of RECORDED_STATUS_NAMES) {
    const classification = classifyLegacyRun({
      statusFact: present({ state: 'finished', status: outcome }),
      metaFact: present({ status: outcome }),
      liveness: null,
    });
    assert.deepEqual(classification, {
      evidence: 'legacy', lifecycle: 'terminal', outcome, outcomeReason: null, endCause: null,
    });
    assert.ok(Object.isFrozen(classification));
  }
});

test('exports frozen lifecycle and outcome reason vocabularies', () => {
  assert.deepEqual(Object.values(LIFECYCLE), ['in_flight', 'terminal', 'indeterminate']);
  assert.deepEqual(Object.values(OUTCOME_REASON), [
    'not_terminal', 'closure_unproven', 'absent', 'unreadable', 'invalid', 'unrecognized', 'conflict',
  ]);
  assert.ok(Object.isFrozen(LIFECYCLE));
  assert.ok(Object.isFrozen(OUTCOME_REASON));
});
