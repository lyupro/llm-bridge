/** OW-075 A3c / OW-077: the completed migration must never regain an implicit next action. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lex } from '../order-guard/lexer.mjs';
import { die } from '../../src/home/lib/runner/args.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';
import { writeFailure } from '../../src/home/lib/meta/run-state.mjs';
import { makeTempTree } from '../temp-tree.mjs';

// Split only at the current level: message builders can contain their own calls and objects.
function splitArguments(tokens) {
  const parts = [];
  const stack = [];
  let start = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.literal) {
      // The shared lexer exposes template expressions too; their commas belong to the template.
      while (tokens[i + 1]?.start < token.end) i += 1;
      continue;
    }
    if ('([{'.includes(token.value)) stack.push(token.value);
    else if (')]}'.includes(token.value)) {
      assert.equal(stack.pop(), { ')': '(', ']': '[', '}': '{' }[token.value]);
    } else if (token.value === ',' && stack.length === 0) {
      parts.push(tokens.slice(start, i));
      start = i + 1;
    }
  }
  assert.equal(stack.length, 0, 'unbalanced argument list');
  if (start < tokens.length) parts.push(tokens.slice(start));
  return parts;
}

function dieCalls(source, name = 'die') {
  const { tokens } = lex(source);
  const calls = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].literal || tokens[i].value !== name || tokens[i + 1]?.value !== '(' ||
        tokens[i - 1]?.value === 'function') continue;
    let depth = 1;
    let end = i + 2;
    for (; end < tokens.length; end += 1) {
      const token = tokens[end];
      if (token.literal) {
        while (tokens[end + 1]?.start < token.end) end += 1;
        continue;
      }
      if (token.value === '(') depth += 1;
      if (token.value === ')' && --depth === 0) break;
    }
    assert.equal(depth, 0, `unterminated ${name} call`);
    calls.push({ offset: tokens[i].start, args: splitArguments(tokens.slice(i + 2, end)) });
  }
  return calls;
}

function refusalObjects(source) {
  const { tokens } = lex(source);
  const objects = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].literal || tokens[i].value !== 'refusal' ||
        tokens[i + 1]?.value !== ':' || tokens[i + 2]?.value !== '{') continue;
    let depth = 1;
    let end = i + 3;
    for (; end < tokens.length; end += 1) {
      const token = tokens[end];
      if (token.literal) {
        while (tokens[end + 1]?.start < token.end) end += 1;
        continue;
      }
      if (token.value === '{') depth += 1;
      if (token.value === '}' && --depth === 0) break;
    }
    assert.equal(depth, 0, 'unterminated refusal object');
    objects.push({ offset: tokens[i].start, properties: splitArguments(tokens.slice(i + 3, end)) });
  }
  return objects;
}

function propertyValue(properties, key) {
  const matches = properties.filter((property) => property[0]?.value === key && property[1]?.value === ':');
  assert.equal(matches.length, 1, `object must have one ${key}: key`);
  return matches[0].slice(2);
}

function isMember(tokens, object, member) {
  return tokens.length === 3 && [object, '.', member].every((part, i) =>
    !tokens[i].literal && tokens[i].value === part);
}

function assertLiteralAction(value) {
  assert.equal(value.length, 1, 'action must be a single string literal');
  assert.ok(value[0].literal && /^(['"])[a-z][a-z-]*\1$/.test(value[0].value),
    'action must name a literal next-action variant');
  assert.doesNotThrow(() => orderDiagnosticMessage('next-action', { variant: value[0].value.slice(1, -1) }));
}

function assertRefusalObject(properties) {
  const action = propertyValue(properties, 'action');
  // OW-098 D14: handoff-refusal.mjs validates its next-action variants at import.
  if (!isMember(action, 'handoff', 'action')) assertLiteralAction(action);
  propertyValue(properties, 'exit');
}

function objectProperties(options) {
  assert.equal(options[0]?.value, '{', 'options argument must be an object');
  assert.equal(options.at(-1)?.value, '}');
  return splitArguments(options.slice(1, -1));
}

function assertAction(args, name = 'die') {
  const index = { die: 1, deny: 1, writeFailure: 3, writeOwnedRefusal: 0 }[name];
  assert.equal(args.length, index + 1, `${name} needs an action object`);
  const options = name === 'writeOwnedRefusal' ? propertyValue(objectProperties(args[index]), 'failure') : args[index];
  const properties = objectProperties(options);
  const value = propertyValue(properties, 'action');
  // OW-098 D14: handoff-refusal.mjs validates the action against the next-action variants at import.
  if (name === 'die' && ['availability.action', 'handoff.action'].includes(value.map((token) => token.value).join(''))) {
    assert.equal(value.length, 3);
    return;
  }
  // Plan_85 A2b2a1 validates the action at the producer when the wrapper forwards all three fields.
  if (name === 'die' && isMember(value, 'refusal', 'action')) {
    assert.ok(isMember(args[0], 'refusal', 'text'), 'refusal.action requires a refusal.text message');
    assert.ok(isMember(propertyValue(properties, 'exit'), 'refusal', 'exit'), 'refusal.action requires refusal.exit');
    return;
  }
  assertLiteralAction(value);
}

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

test('die rejects missing, numeric and actionless options before printing', (t) => {
  const printed = t.mock.method(console, 'error', () => {});
  const message = orderDiagnosticMessage('next-action-variant-required');
  for (const call of [() => die('x'), () => die('x', 1), () => die('x', {})]) {
    assert.throws(call, { name: 'Error', message });
  }
  assert.equal(printed.mock.callCount(), 0);
});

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
