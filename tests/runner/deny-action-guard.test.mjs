/** Plan_85 A2a: order-gate denials and order evaluator refusals must identify a known next action. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { assertAction, dieCalls } from './action-guard-scanner.mjs';

test('every deny call in order-gate passes an explicit known literal action', (t) => {
  const file = 'src/home/hooks/order-gate.mjs';
  const source = fs.readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
  const calls = dieCalls(source, 'deny');
  const definitionStart = source.indexOf('const deny =');
  const definitionEnd = source.indexOf('let input;', definitionStart);
  assert.ok(definitionStart >= 0 && definitionEnd > definitionStart, 'deny definition boundaries must exist');
  for (const { args, offset } of calls) {
    const location = file + ':' + source.slice(0, offset).split('\n').length;
    assert.ok(offset < definitionStart || offset >= definitionEnd, location + ': definition counted as a call');
    assert.doesNotThrow(() => assertAction(args, 'deny'), location);
  }
  // Plan_85 A2a moved the host-neutral refusals into order-evaluation.mjs; the next test covers them.
  assert.ok(calls.length >= 5, 'scanner found only ' + calls.length + ' deny calls');
  t.diagnostic('validated ' + calls.length + ' deny calls in ' + file);
});

// The action is the third positional argument of refusal(); a choice must be between known literals.
function assertRefusalAction(args) {
  assert.equal(args.length, 3, 'refusal needs rule id, reason and action');
  const action = args[2];
  const literals = action.length === 1 ? action
    : action.filter((token, index) => index !== 0 && action[index - 1].value === '?' || action[index - 1]?.value === ':');
  if (action.length !== 1) {
    assert.ok(action.some((token) => token.value === '?'), 'action must be a literal or a choice between literals');
    assert.equal(literals.length, 2, 'a choice must name exactly two literals');
  }
  for (const token of literals) {
    assert.ok(token.literal && /^(['"])[a-z][a-z-]*\1$/.test(token.value), 'action must name a literal next-action variant');
    assert.doesNotThrow(() => orderDiagnosticMessage('next-action', { variant: token.value.slice(1, -1) }));
  }
}

test('every refusal in the order evaluator passes an explicit known literal action', (t) => {
  const file = 'src/home/lib/order-evaluation.mjs';
  const source = fs.readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
  const calls = dieCalls(source, 'refusal');
  for (const { args, offset } of calls) {
    assert.doesNotThrow(() => assertRefusalAction(args), file + ':' + source.slice(0, offset).split('\n').length);
  }
  assert.ok(calls.length >= 7, 'scanner found only ' + calls.length + ' refusal calls');
  t.diagnostic('validated ' + calls.length + ' refusal calls in ' + file);
});

test('refusal scanner rejects missing, computed and unknown actions', () => {
  for (const source of [
    "refusal('r', reason);", "refusal('r', reason, action);", "refusal('r', reason, 'unknown');",
    "refusal('r', reason, ok ? 'usage' : chosen);", "refusal('r', reason, 'usage' + suffix);",
  ]) {
    const calls = dieCalls(source, 'refusal');
    assert.equal(calls.length, 1);
    assert.throws(() => assertRefusalAction(calls[0].args), { name: 'AssertionError' }, source);
  }
});

test('order-gate emits deny decisions and reasons only inside the deny definition', () => {
  const source = fs.readFileSync(new URL('../../src/home/hooks/order-gate.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('const deny =');
  const end = source.indexOf('let input;', start);
  assert.ok(start >= 0 && end > start, 'deny definition boundaries must exist');
  const decisions = [...source.matchAll(/permissionDecision\s*:\s*(['"])deny\1/g)];
  assert.equal(decisions.length, 1, 'deny must have exactly one decision emitter');
  assert.ok(decisions[0].index >= start && decisions[0].index < end, 'deny decision must be inside deny');
  assert.doesNotMatch(source.slice(0, start) + source.slice(end), /permissionDecisionReason/,
    'deny reasons must be emitted only inside deny');
});

test('deny scanner rejects missing, computed, unknown and actionless options', () => {
  for (const source of [
    'deny(x);', 'deny(x, { action: variable });',
    "deny(x, { action: 'bogus' });", 'deny(x, {});',
    'deny(x, { action: availability.action });',
    'deny(x, { action: handoff.action });',
  ]) {
    const calls = dieCalls(source, 'deny');
    assert.equal(calls.length, 1);
    assert.throws(() => assertAction(calls[0].args, 'deny'), { name: 'AssertionError' });
  }
  const calls = dieCalls("const deny = (reason, how) => {};\ndeny(x, { action: 'usage' });", 'deny');
  assert.equal(calls.length, 1, 'the const deny definition must not be counted as a call');
  assert.doesNotThrow(() => assertAction(calls[0].args, 'deny'));
});
