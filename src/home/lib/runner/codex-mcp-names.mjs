/** Reads only MCP server names from the effective personal Codex configuration. */
import fs from 'node:fs';
import path from 'node:path';
import { resolveCodexHome } from '../codex-home.mjs';

const unavailable = 'unavailable';
const namesByFile = new Map();
const bareKey = /[A-Za-z0-9_-]+/y;

function horizontalEnd(source, cursor) {
  while (source[cursor] === ' ' || source[cursor] === '\t') cursor++;
  return cursor;
}

function commentEnd(source, cursor) {
  const newline = source.indexOf('\n', cursor);
  return newline === -1 ? source.length : newline;
}

function stringEnd(source, start, allowMultiline) {
  const quote = source[start];
  const delimiter = quote.repeat(3);
  const multiline = allowMultiline && source.startsWith(delimiter, start);
  for (let cursor = start + (multiline ? 3 : 1); cursor < source.length; cursor++) {
    const character = source[cursor];
    if (!multiline && /[\x00-\x08\x0a-\x1f\x7f]/.test(character)) return -1;
    if (quote === '"' && character === '\\') {
      if (!multiline && source[cursor + 1] === '\n') return -1;
      cursor++;
    } else if (character === quote) {
      if (!multiline) return cursor + 1;
      if (!source.startsWith(delimiter, cursor)) continue;
      // TOML allows one or two content quotes immediately before the closing delimiter.
      let end = cursor + 3;
      while (source[end] === quote) end++;
      return end - cursor <= 5 ? end : -1;
    }
  }
  return -1;
}

function readKeyPath(source, cursor) {
  const keys = [];
  for (;;) {
    cursor = horizontalEnd(source, cursor);
    const quote = source[cursor];
    if (quote === '"' || quote === "'") {
      const end = stringEnd(source, cursor, false);
      if (end === -1) return null;
      keys.push({ name: source.slice(cursor + 1, end - 1), quote });
      cursor = end;
    } else {
      bareKey.lastIndex = cursor;
      const match = bareKey.exec(source);
      if (!match) return null;
      keys.push({ name: match[0] });
      cursor = bareKey.lastIndex;
    }
    cursor = horizontalEnd(source, cursor);
    if (source[cursor] !== '.') return { keys, end: cursor };
    cursor++;
  }
}

function usesEscapes(key) {
  return key.quote === '"' && key.name.includes('\\');
}

function isMcpRoot(key) {
  if (!usesEscapes(key)) return key.name === 'mcp_servers';
  // Only ASCII Unicode escapes can spell this namespace. Recognise aliases so they fail closed.
  const name = key.name.replace(/\\(?:u([\da-fA-F]{4})|U([\da-fA-F]{8})|.)/g, (escape, short, long) => {
    const code = Number.parseInt(short ?? long, 16);
    return code <= 0x7f ? String.fromCharCode(code) : escape;
  });
  return name === 'mcp_servers';
}

function valueEnd(source, start) {
  let cursor = horizontalEnd(source, start);
  if (cursor === source.length || source[cursor] === '\n' || source[cursor] === '#') return -1;
  const closing = [];
  while (cursor < source.length) {
    const character = source[cursor];
    if (character === '\n' || character === '#') {
      if (closing.length === 0) return cursor;
      if (character === '#') cursor = commentEnd(source, cursor);
    } else if (character === '"' || character === "'") {
      cursor = stringEnd(source, cursor, true);
      if (cursor === -1) return -1;
      continue;
    } else if (character === '[' || character === '{') {
      closing.push(character === '[' ? ']' : '}');
    } else if (character === ']' || character === '}') {
      if (closing.pop() !== character) return -1;
    }
    cursor++;
  }
  return closing.length === 0 ? cursor : -1;
}

function scanNames(source) {
  const names = new Set();
  let cursor = 0;
  let atRoot = true;
  let atMcpRoot = false;
  while (cursor < source.length) {
    cursor = horizontalEnd(source, cursor);
    if (source[cursor] === '#') cursor = commentEnd(source, cursor);
    if (source[cursor] === '\n') {
      cursor++;
      continue;
    }
    if (cursor === source.length) break;

    if (source[cursor] === '[') {
      const arrayTable = source[cursor + 1] === '[';
      const header = readKeyPath(source, cursor + (arrayTable ? 2 : 1));
      const close = arrayTable ? ']]' : ']';
      if (!header || !source.startsWith(close, header.end)) return unavailable;
      cursor = horizontalEnd(source, header.end + close.length);
      if (cursor < source.length && source[cursor] !== '#' && source[cursor] !== '\n') return unavailable;

      const [root, server] = header.keys;
      const mcp = isMcpRoot(root);
      atRoot = false;
      atMcpRoot = mcp && !server;
      // OW-140 D1: a false name makes Codex fail with invalid transport. Use only explicit tables.
      if (mcp) {
        if ((arrayTable && header.keys.length <= 2) || (server && usesEscapes(server))) return unavailable;
        if (header.keys.length === 2) {
          if (root.quote) return unavailable;
          names.add(server.name);
        }
      }
    } else {
      const assignment = readKeyPath(source, cursor);
      if (!assignment || source[assignment.end] !== '=') return unavailable;
      if (atMcpRoot || (atRoot && isMcpRoot(assignment.keys[0]))) return unavailable;
      // A value can span lines and contain convincing headers, so skip it as a single unit.
      cursor = valueEnd(source, assignment.end + 1);
      if (cursor === -1) return unavailable;
    }
  }
  return Object.freeze([...names]);
}

export function readCodexMcpNames({ env, homedir } = {}) {
  const home = resolveCodexHome({ env, homedir });
  // A Windows path rooted on the current drive still depends on the launch directory.
  if (!path.isAbsolute(home) || (process.platform === 'win32' && path.parse(home).root.length === 1)) {
    return unavailable;
  }
  const file = path.join(home, 'config.toml');
  if (!namesByFile.has(file)) {
    let names;
    try {
      const bytes = fs.readFileSync(file);
      const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      names = scanNames(source.replaceAll('\r\n', '\n'));
    } catch (error) {
      names = error.code === 'ENOENT' ? Object.freeze([]) : unavailable;
    }
    // Keep a process-local snapshot of the answer, without retaining any personal values.
    namesByFile.set(file, names);
  }
  return namesByFile.get(file);
}
