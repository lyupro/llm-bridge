/** OW-098 7.4g5d: failure writers must receive an explicit next action before writing artifacts. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { writeFailure } from '../../src/home/lib/meta/run-state.mjs';
import { makeTempTree } from '../temp-tree.mjs';
import { assertAction, dieCalls } from './action-guard-scanner.mjs';

test('every failure caller under src/home/lib passes an explicit known literal action to writeFailure', (t) => {
  const root = fileURLToPath(new URL('../../src/home/lib/', import.meta.url));
  const files = fs.readdirSync(root, { recursive: true }).filter((file) => file.endsWith('.mjs'));
  const writer = path.join('runner', 'owned-refusal.mjs');
  let directCount = 0;
  let ownedCount = 0;
  let forwardingCount = 0;
  for (const file of files) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    for (const { args, offset } of dieCalls(source, 'writeFailure')) {
      if (file === writer) {
        // OW-098 7.4g5d: the caller's failure object must reach the writer unchanged.
        forwardingCount += 1;
        assert.match(source, /\bfunction writeOwnedRefusal\(\{\s*runDir,\s*agent,\s*reason,\s*failure,/);
        assert.deepEqual(args.map((arg) => arg.map((token) => token.value)),
          [['runDir'], ['agent'], ['reason'], ['failure']], 'owned refusal must forward the failure object');
        continue;
      }
      directCount += 1;
      assert.doesNotThrow(() => assertAction(args, 'writeFailure'),
        file + ':' + source.slice(0, offset).split('\n').length);
    }
    for (const { args, offset } of dieCalls(source, 'writeOwnedRefusal')) {
      ownedCount += 1;
      assert.doesNotThrow(() => assertAction(args, 'writeOwnedRefusal'),
        file + ':' + source.slice(0, offset).split('\n').length);
    }
  }
  assert.equal(forwardingCount, 1, 'owned refusals must forward through one writeFailure call');
  assert.ok(directCount >= 2, `scanner found only ${directCount} direct writeFailure calls`);
  assert.ok(ownedCount >= 5, `scanner found only ${ownedCount} writeOwnedRefusal calls`);
  t.diagnostic(`validated ${directCount} direct and ${ownedCount} forwarded failure callers in ${files.length} modules`);
});

test('writeFailure scanner rejects positional, missing, nested, unknown and computed actions', () => {
  for (const options of ['', ', []', ', [], true', ', {}', ", { nested: { action: 'usage' } }",
    ", { action: 'unknown' }", ', { action: chosen }', ', { action: availability.action }',
    ', { action: handoff.action }',
    ", { action: 'usage' + suffix }"]) {
    const calls = dieCalls('writeFailure(dir, agent, reason' + options + ');', 'writeFailure');
    assert.equal(calls.length, 1);
    assert.throws(() => assertAction(calls[0].args, 'writeFailure'), { name: 'AssertionError' });
  }
});

test('owned refusal scanner requires a failure object with an explicit known literal action', () => {
  const name = 'writeOwnedRefusal';
  const [valid] = dieCalls("writeOwnedRefusal({ failure: { action: 'usage' } });", name);
  assert.doesNotThrow(() => assertAction(valid.args, name));
  for (const options of ["{ action: 'usage' }", "{ nested: { failure: { action: 'usage' } } }",
    '{ failure: options }', '{ failure: {} }', "{ failure: { nested: { action: 'usage' } } }",
    '{ failure: { action: chosen } }', "{ failure: { action: 'unknown' } }",
    "{ failure: { action: 'usage' }, failure: {} }"]) {
    const calls = dieCalls(`writeOwnedRefusal(${options});`, name);
    assert.equal(calls.length, 1);
    assert.throws(() => assertAction(calls[0].args, name), { name: 'AssertionError' });
  }
});

test('writeFailure rejects absent action options before writing artifacts', () => {
  const dir = makeTempTree('failure-action-required-');
  const message = orderDiagnosticMessage('next-action-variant-required');
  for (const options of [undefined, null, 1, [], {}, { action: undefined }]) {
    assert.throws(() => writeFailure(dir, 'codex-build', 'fixture failure', options), { name: 'Error', message });
    assert.deepEqual(fs.readdirSync(dir), []);
  }
  assert.throws(() => writeFailure(dir, 'codex-build', 'fixture failure'), { name: 'Error', message });
});
