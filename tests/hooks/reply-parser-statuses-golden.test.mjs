/** Pins the status claims recognized by the reply hook before OW-098 D9 moves their ownership. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseReply } from '../../src/home/hooks/reply-parser.mjs';

const claims = [
  ['OK — finished', 'OK'],
  ['FAIL — worker failed', 'FAIL'],
  ['LIMIT — quota exhausted', 'LIMIT'],
  ['UNAVAILABLE — executor signed out', 'UNAVAILABLE'],
  ['CAPACITY — selected model overloaded', 'CAPACITY'],
  ['`OK` — finished', 'OK'],
  ['`FAIL` — worker failed', 'FAIL'],
  ['`LIMIT` — quota exhausted', 'LIMIT'],
  ['`UNAVAILABLE` — executor signed out', 'UNAVAILABLE'],
  ['`CAPACITY` — selected model overloaded', 'CAPACITY'],
];

for (const [reply, claimed] of claims) {
  test(`recognizes ${reply}`, () => {
    assert.deepEqual(parseReply(reply), { runDirs: [], claimed });
  });
}

// Characterized as-is: a later line can win because the parser checks statuses in a fixed order.
for (const [reply, claimed] of [
  ['FAIL — worker failed\nOK — finished', 'OK'],
  ['LIMIT — quota exhausted\nFAIL — worker failed', 'FAIL'],
  ['UNAVAILABLE — executor signed out\nLIMIT — quota exhausted', 'LIMIT'],
  ['CAPACITY — model overloaded\nUNAVAILABLE — executor signed out', 'UNAVAILABLE'],
  ['OK — finished\nCAPACITY — model overloaded', 'OK'],
]) {
  test(`prefers ${claimed} in ${JSON.stringify(reply)}`, () => {
    assert.deepEqual(parseReply(reply), { runDirs: [], claimed });
  });
}

for (const reply of [
  'OKAY — finished',
  'FAILURE — worker failed',
  'LIMITED — quota exhausted',
  'UNAVAILABLEISH — executor signed out',
  'CAPACITYLESS — model overloaded',
  'Refused: scout requires a Questions section before it can start.',
]) {
  test(`recognizes no status in ${reply}`, () => {
    assert.deepEqual(parseReply(reply), { runDirs: [], claimed: undefined });
  });
}
