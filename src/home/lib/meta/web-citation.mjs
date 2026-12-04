/** Recognizes the two whole-item web citation forms accepted by OW-112 D1. */

function markdownTarget(item) {
  if (/\r?\n[^\S\r\n]*\r?\n/u.test(item)) return null;
  let brackets = 0;
  for (const { 0: token, index } of item.matchAll(/\\[^\r\n]|[\[\]]/g)) {
    if (token === '[') brackets++;
    if (token !== ']') continue;
    brackets--;
    const opensTarget = item[index + 1] === '(';
    if (brackets === 0) {
      return opensTarget && item.endsWith(')') ? item.slice(index + 2, -1) : null;
    }
    if (opensTarget) return null; // An inner link would prevent the outer text from being a link.
  }
  return null;
}

export function parseWebCitation(evidence) {
  if (typeof evidence !== 'string') return null;
  const item = evidence.trim();
  let target = item;
  if (item.startsWith('[')) {
    target = markdownTarget(item);
    if (!target) return null;
    // An early closing delimiter would leave non-citation text or a second link in the item.
    let parentheses = 0;
    for (const character of target) {
      if (character === '(') parentheses++;
      if (character === ')') parentheses--;
      if (parentheses < 0) return null;
    }
    if (parentheses !== 0) return null;
  }
  // URL parsing alone accepts trailing prose in fragments and repairs malformed schemes.
  if (!/^https?:\/\/[^/?#]/i.test(target) || /[\s\u0000-\u001f\u007f<>\\]/u.test(target)) return null;
  return URL.parse(target);
}
