/** Escapes terminal controls and clips essence prose at whole-token boundaries. */

export const byteLength = (text) => Buffer.byteLength(text, 'utf8');

export function terminalAtom(text) {
  // Keep dangerous controls visible, especially inside a path where removal would change its spelling.
  return String(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) =>
    `\\u{${char.codePointAt(0).toString(16)}}`);
}

export function terminalProse(text) {
  return terminalAtom(text.replace(/[\r\n\t\p{Zl}\p{Zp}]+/gu, ' ')).trim();
}

export const ELLIPSIS = '…';

export function clipProse(text, budget) {
  // Backtick spans, Markdown links and quoted path-like values can contain spaces.
  const tokens = /`+[^`]+`+|\[[^\]]*\]\([^)]*\)|"[^"\n]*[\\/][^"\n]*"|[^\s`]+|`+/gu;
  const available = budget - byteLength(` ${ELLIPSIS}`);
  let end = 0;
  let used = 0;
  for (const token of text.matchAll(tokens)) {
    const next = token.index + token[0].length;
    used += byteLength(text.slice(end, next));
    if (used > available) break;
    end = next;
  }
  return end ? `${text.slice(0, end)} ${ELLIPSIS}` : ELLIPSIS;
}
