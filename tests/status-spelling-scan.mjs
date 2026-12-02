/** Finds installed-home status spellings and routing that bypass the recorded-status owner. */
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { RECORDED_STATUS_NAMES } from '../src/home/lib/runner/recorded-statuses.mjs';
import { lex, lineAt } from './order-guard/lexer.mjs';

const OWNER = 'src/home/lib/runner/recorded-statuses.mjs';
const statusNames = new Set(RECORDED_STATUS_NAMES);
const identifier = /^[A-Za-z_$][\w$]*$/;
const closing = new Map([[')', '('], [']', '['], ['}', '{']]);

function hasStatusAlternation(regex) {
  const body = regex.slice(1, regex.lastIndexOf('/'));
  const groups = [{ branch: '', statusBranches: 0 }];
  const isStatusBranch = (branch) => statusNames.has(branch.replace(/^\^|\$$/g, ''));
  // Consume escapes and character classes as units so their pipes and parentheses stay literal.
  for (const [part] of body.matchAll(/\\.|[(]\?(?:[:=!]|<[=!]|<[^>]+>)|\[(?:\\.|[^\]\\])*\]|./gs)) {
    const group = groups.at(-1);
    if (part.startsWith('(')) {
      groups.push({
        branch: '', statusBranches: 0, hasAlternation: false,
        consumes: !/^\(\?(?:[=!]|<[=!])/.test(part),
      });
    } else if (part === '|') {
      group.hasAlternation = true;
      if (isStatusBranch(group.branch)) group.statusBranches += 1;
      if (group.statusBranches >= 2) return true;
      group.branch = '';
    } else if (part === ')' && groups.length > 1) {
      if (group.statusBranches && isStatusBranch(group.branch)) return true;
      groups.pop();
      const singleStatus = group.consumes && !group.hasAlternation && isStatusBranch(group.branch);
      groups.at(-1).branch += singleStatus ? group.branch : '()';
    } else {
      group.branch += part;
    }
  }
  const root = groups[0];
  return root.statusBranches > 0 && isStatusBranch(root.branch);
}

function pairedGroups(tokens) {
  const ends = new Map();
  const opens = [];
  for (const [index, { value }] of tokens.entries()) {
    if (value === '(' || value === '[' || value === '{') opens.push(index);
    else if (closing.has(value) && tokens[opens.at(-1)]?.value === closing.get(value)) {
      ends.set(opens.pop(), index);
    }
  }
  return ends;
}

function isIf(tokens, index) {
  return tokens[index]?.value === 'if' && tokens[index + 1]?.value === '('
    && tokens[index - 1]?.value !== '.';
}

function afterStatement(tokens, groups, start) {
  const word = tokens[start]?.value;
  if (word === '{' && groups.has(start)) return groups.get(start) + 1;
  if (isIf(tokens, start) && groups.has(start + 1)) {
    // An unbraced nested if owns its own else before the enclosing chain can continue.
    const end = afterStatement(tokens, groups, groups.get(start + 1) + 1);
    return tokens[end]?.value === 'else' ? afterStatement(tokens, groups, end + 1) : end;
  }
  if (['for', 'while', 'with'].includes(word)) {
    const open = tokens[start + 1]?.value === 'await' ? start + 2 : start + 1;
    if (groups.has(open)) return afterStatement(tokens, groups, groups.get(open) + 1);
  }
  if (word === 'do') {
    const afterBody = afterStatement(tokens, groups, start + 1);
    if (tokens[afterBody]?.value === 'while' && groups.has(afterBody + 1)) {
      const end = groups.get(afterBody + 1) + 1;
      return tokens[end]?.value === ';' ? end + 1 : end;
    }
  }
  if (identifier.test(word) && tokens[start + 1]?.value === ':') {
    return afterStatement(tokens, groups, start + 2);
  }
  for (let index = start; index < tokens.length; index = (groups.get(index) ?? index) + 1) {
    const { value } = tokens[index];
    if (value === ';') return index + 1;
    if (value === '}' || (value === 'else' && tokens[index - 1]?.value !== '.')
      || (index > start && isIf(tokens, index))) return index;
  }
  return tokens.length;
}

function statusMember(tokens, index) {
  const name = tokens[index + 2]?.value;
  if (tokens[index]?.value === 'RECORDED_STATUS' && tokens[index + 1]?.value === '.'
    && name && identifier.test(name)) return name;
  return null;
}

function statusChain(tokens, groups, start) {
  const names = new Set();
  let branch = start;
  while (groups.has(branch + 1)) {
    const close = groups.get(branch + 1);
    for (let index = branch + 2; index < close; index += 1) {
      const name = statusMember(tokens, index);
      if (statusNames.has(name)) names.add(name);
    }
    const next = afterStatement(tokens, groups, close + 1);
    if (tokens[next]?.value !== 'else' || !isIf(tokens, next + 1)) break;
    branch = next + 1;
  }
  return branch !== start && names.size >= 2 ? [...names] : [];
}

export function findStatusSpellings(source, file) {
  if (posix.normalize(file.replaceAll('\\', '/')) === OWNER) return [];
  const { tokens } = lex(source);
  const groups = pairedGroups(tokens);
  const findings = [];
  const add = (token, rule, spelling) => findings.push({
    file, line: lineAt(source, token.start), rule, spelling,
  });

  for (const [index, token] of tokens.entries()) {
    const { value, start, end, literal } = token;
    if (literal) {
      const spelling = source.slice(start + 1, end - 1);
      if (statusNames.has(spelling)) add(token, 'literal', spelling);
    } else if (value.length > 1 && value.startsWith('/') && hasStatusAlternation(value)) {
      add(token, 'regex', value);
    }

    const name = statusMember(tokens, index);
    if (name) {
      const spelling = 'RECORDED_STATUS.' + name;
      if (!statusNames.has(name)) add(token, 'unknown-member', spelling);
      if (tokens[index - 1]?.value === 'case' && tokens[index + 3]?.value === ':') {
        add(tokens[index - 1], 'switch', spelling);
      }
    }
    if (isIf(tokens, index) && tokens[index - 1]?.value !== 'else') {
      const names = statusChain(tokens, groups, index);
      if (names.length) add(token, 'chain', names.map((name) => 'RECORDED_STATUS.' + name).join(', '));
    }
  }
  return findings;
}

export function scanStatusSpellings(rootDir, files) {
  const findings = [];
  for (const file of files) {
    findings.push(...findStatusSpellings(readFileSync(join(rootDir, file), 'utf8'), file));
  }
  return findings;
}
