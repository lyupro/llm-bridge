/** Parses the native OpenCode 2.4.5 log grammar for Plan_84 D11. */

export function parseOpenCodeLog(text) {
  if (typeof text !== 'string' || !text.endsWith('\n') || text.includes('\r')) {
    return { error: 'log-malformed' };
  }

  // Scout 2026-12-07_123422_plan84-s4c3b3-log-records-20261207 Q1 found a second
  // escaping layer around argv and paths. Consume every field in place so D11
  // cannot accept a valid-looking fragment with unparsed text on either side.
  const field = /([A-Za-z]+(?:\.[A-Za-z]+)*)=(?:"((?:[^"\\]|\\["\\])*)"|([^\s"\\]+))/y;
  const records = [];
  for (const line of text.slice(0, -1).split('\n')) {
    const record = [];
    const keys = new Set();
    field.lastIndex = 0;
    for (;;) {
      const match = field.exec(line);
      if (!match) return { error: 'log-malformed' };
      const [, key, quotedValue, bareValue] = match;
      if (keys.has(key)) return { error: 'log-malformed' };
      keys.add(key);
      const quoted = quotedValue !== undefined;
      const value = quoted ? quotedValue.replace(/\\(["\\])/g, '$1') : bareValue;
      record.push({ key, value, quoted });

      if (field.lastIndex === line.length) break;
      if (line[field.lastIndex] !== ' ') return { error: 'log-malformed' };
      field.lastIndex += 1;
    }
    records.push(record);
  }
  return { records };
}

export function decodeLogArgs(value) {
  if (typeof value !== 'string') return null;
  try {
    const args = JSON.parse(value);
    return Array.isArray(args) && args.every((arg) => typeof arg === 'string') ? args : null;
  } catch {
    return null;
  }
}
