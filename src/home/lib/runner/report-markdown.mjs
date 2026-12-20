/** Markdown primitives shared by the runner-rendered reports. */
export function lf(text) {
  if (typeof text !== 'string') throw new TypeError('Expected report text to be a string.');
  return text.replace(/\r\n?/g, '\n');
}

// OW-097 D1 leaves the report structure to the runner, so every line of supplied prose stays quoted.
export function quote(text, indent = '') {
  return lf(text).split('\n').map((line) => `${indent}> ${line}`).join('\n');
}

export function field(label, value) {
  return `${label}\n\n${quote(value)}`;
}

export function codeSpan(value) {
  if (typeof value !== 'string' || /[\r\n\u2028\u2029]/.test(value)) {
    throw new TypeError('Expected a single-line report identifier.');
  }
  let length = 1;
  for (const match of value.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
  const delimiter = '`'.repeat(length);
  const padding = value.startsWith('`') || value.endsWith('`') ? ' ' : '';
  return `${delimiter}${padding}${value}${padding}${delimiter}`;
}

export function integer(value) {
  if (!Number.isInteger(value)) throw new TypeError('Expected a report count or index to be an integer.');
  return value;
}

export function reportList(values, render) {
  if (!Array.isArray(values)) throw new TypeError('Expected a report list to be an array.');
  return values.length ? values.map((value, index) => render(value, index)) : ['None.'];
}

export function reportHeader(run, role) {
  return `- Run: ${codeSpan(run)}\n- Role: ${codeSpan(role)}`;
}
