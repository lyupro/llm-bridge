/** OW-075 A3c / OW-077: scan source text for call sites and refusal objects and verify their known literal actions. */
import assert from 'node:assert/strict';
import { lex } from '../order-guard/lexer.mjs';
import { orderDiagnosticMessage } from '../../src/home/lib/order-diagnostics.mjs';

// Split only at the current level: message builders can contain their own calls and objects.
export function splitArguments(tokens) {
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

export function dieCalls(source, name = 'die') {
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

export function refusalObjects(source) {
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

export function propertyValue(properties, key) {
  const matches = properties.filter((property) => property[0]?.value === key && property[1]?.value === ':');
  assert.equal(matches.length, 1, `object must have one ${key}: key`);
  return matches[0].slice(2);
}

export function isMember(tokens, object, member) {
  return tokens.length === 3 && [object, '.', member].every((part, i) =>
    !tokens[i].literal && tokens[i].value === part);
}

export function assertLiteralAction(value) {
  assert.equal(value.length, 1, 'action must be a single string literal');
  assert.ok(value[0].literal && /^(['"])[a-z][a-z-]*\1$/.test(value[0].value),
    'action must name a literal next-action variant');
  assert.doesNotThrow(() => orderDiagnosticMessage('next-action', { variant: value[0].value.slice(1, -1) }));
}

export function assertRefusalObject(properties) {
  const action = propertyValue(properties, 'action');
  // OW-098 D14: handoff-refusal.mjs validates its next-action variants at import.
  if (!isMember(action, 'handoff', 'action')) assertLiteralAction(action);
  propertyValue(properties, 'exit');
}

export function objectProperties(options) {
  assert.equal(options[0]?.value, '{', 'options argument must be an object');
  assert.equal(options.at(-1)?.value, '}');
  return splitArguments(options.slice(1, -1));
}

export function assertAction(args, name = 'die') {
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
