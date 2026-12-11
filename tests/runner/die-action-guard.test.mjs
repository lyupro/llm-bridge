/** OW-075 A3c / OW-077: the completed migration must never regain an implicit next action. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { die } from '../../src/home/lib/runner/args.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { assertAction, assertRefusalObject, dieCalls, refusalObjects } from './action-guard-scanner.mjs';

test('every die call under src/home/lib passes an explicit known action', (t) => {
  const root = fileURLToPath(new URL('../../src/home/lib/', import.meta.url));
  const files = fs.readdirSync(root, { recursive: true }).filter((file) => file.endsWith('.mjs'));
  let count = 0;
  for (const file of files) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    for (const { args, offset } of dieCalls(source)) {
      count += 1;
      assert.doesNotThrow(() => assertAction(args), `${file}:${source.slice(0, offset).split('\n').length}`);
    }
  }
  // A2b2a1 and A2b2a2 moved checks into decision functions. The producer scan covers those actions.
  assert.ok(count >= 22, `scanner found only ${count} die calls`);
  t.diagnostic(`validated ${count} die calls in ${files.length} modules`);
});

test('every refusal object under src/home/lib defines a known action and an exit', (t) => {
  const root = fileURLToPath(new URL('../../src/home/lib/', import.meta.url));
  const files = fs.readdirSync(root, { recursive: true }).filter((file) => file.endsWith('.mjs'));
  let count = 0;
  for (const file of files) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    for (const { properties, offset } of refusalObjects(source)) {
      count += 1;
      assert.doesNotThrow(() => assertRefusalObject(properties), `${file}:${source.slice(0, offset).split('\n').length}`);
    }
  }
  // A2b2a2 adds fourteen refusal objects across the pass gate and its input helpers.
  assert.ok(count >= 19, `scanner found only ${count} refusal objects`);
  t.diagnostic(`validated ${count} refusal objects in ${files.length} modules`);
});

test('scanner skips definitions, comments and strings and balances complete call arguments', () => {
  const source = [
    'function die(message, options) {}',
    '// die("comment");',
    '/* die("block comment"); */',
    'const text = "die(\\"string\\")";',
    "const template = `die('template')`;",
    "die(build(nested('),'), { items: [one(), two()] }), { action: 'usage' });",
    "die(`text ${nested(')', 2)}`, { action: availability.action, exit: 1 });",
    'die(handoff.message, { action: handoff.action });',
    'die(refusal.text, { action: refusal.action, exit: refusal.exit });',
  ].join('\n');
  const calls = dieCalls(source);
  assert.equal(calls.length, 4);
  for (const { args } of calls) assertAction(args);
});

test('scanner rejects missing, numeric, nested, unknown and computed actions', () => {
  for (const source of [
    "die('x');", "die('x', 1);", "die('x', {});",
    "die('x', { nested: { action: 'usage' } });",
    "die('x', { action: 'unknown' });", "die('x', { action: chosen });",
    "die('x', { action: 'usage' + suffix });",
  ]) {
    const calls = dieCalls(source);
    assert.equal(calls.length, 1);
    assert.throws(() => assertAction(calls[0].args), { name: 'AssertionError' });
  }
});

test('scanner rejects refusal.action without forwarding refusal.text and refusal.exit', () => {
  for (const source of [
    'die(refusal.text, { action: refusal.action });',
    'die(refusal.text, { action: refusal.action, exit: EXIT.FAIL });',
    'die(refusal.text, { action: refusal.action, exit: refusal.exit, exit: EXIT.FAIL });',
    'die(other.text, { action: refusal.action, exit: refusal.exit });',
  ]) {
    const calls = dieCalls(source);
    assert.equal(calls.length, 1);
    assert.throws(() => assertAction(calls[0].args), { name: 'AssertionError' }, source);
  }
});

test('refusal object scanner rejects missing, duplicate and invalid required properties', () => {
  for (const properties of [
    'text, exit: EXIT.USAGE',
    'text, action: chosen, exit: EXIT.USAGE',
    'text, action: other.action, exit: EXIT.USAGE',
    "text, action: 'bogus', exit: EXIT.USAGE",
    "text, action: 'usage' + suffix, exit: EXIT.USAGE",
    "text, action: 'usage'",
    "text, action: 'usage', action: 'usage', exit: EXIT.USAGE",
    "text, action: 'usage', exit: EXIT.USAGE, exit: EXIT.FAIL",
  ]) {
    const objects = refusalObjects(`return { refusal: { ${properties} } };`);
    assert.equal(objects.length, 1);
    assert.throws(() => assertRefusalObject(objects[0].properties), { name: 'AssertionError' }, properties);
  }
});

test('refusal object scanner accepts literal and handoff actions and balances nested values', () => {
  const source = [
    '// refusal: { action: chosen }',
    'const text = "refusal: { action: chosen }";',
    'const empty = { refusal: null };',
    "const first = { refusal: { text: build({ items: [one(), two()] }), action: 'usage', exit: EXIT.USAGE } };",
    'const second = { refusal: { exit: EXIT.FAIL, action: "runner-fault", text, } };',
    'const third = { refusal: { text: handoff.message, action: handoff.action, exit: EXIT.USAGE } };',
  ].join('\n');
  const objects = refusalObjects(source);
  assert.equal(objects.length, 3);
  for (const { properties } of objects) assertRefusalObject(properties);
});

test('die rejects missing, numeric and actionless options before printing', (t) => {
  const printed = t.mock.method(console, 'error', () => {});
  const message = orderDiagnosticMessage('next-action-variant-required');
  for (const call of [() => die('x'), () => die('x', 1), () => die('x', {})]) {
    assert.throws(call, { name: 'Error', message });
  }
  assert.equal(printed.mock.callCount(), 0);
});
