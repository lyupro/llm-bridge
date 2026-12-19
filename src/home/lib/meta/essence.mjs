/** Renders the OW-143 essence within its complete UTF-8 output budget. */
import { RECORDED_STATUS } from '../runner/recorded-statuses.mjs';
import { essenceContent } from './essence-content.mjs';
import { byteLength, clipProse, ELLIPSIS, terminalAtom, terminalProse } from './essence-text.mjs';

export const ESSENCE_LIMIT = 8192;
const lineBytes = (line) => byteLength(line) + 1;
const totalBytes = (items) => items.reduce((total, item) => total + item.size, 0);

function prepareRow({ label, anchor, text, kind, excerptBytes, textLabel }) {
  const hasAnchor = ['string', 'number', 'boolean'].includes(typeof anchor) || anchor === null;
  const body = typeof text === 'string' ? terminalProse(text) : '';
  if (!hasAnchor && !body) return [];
  const prefix = `${label}:${hasAnchor ? ` ${terminalAtom(anchor)}` : ''}${body && textLabel ? ` | ${textLabel}:` : ''}`;
  const full = body ? `${prefix} ${body}` : prefix;
  return [{ prefix, body, full, kind, excerptBytes, size: lineBytes(full) }];
}

function count(counts, field) {
  counts.set(field, (counts.get(field) ?? 0) + 1);
}

function omissionLine(counts) {
  return counts.size ? `Omitted: ${[...counts].map(([field, n]) => `${field}=${n}`).join(', ')}.` : '';
}

function fitBlock(block, allowance, counts) {
  let remaining = allowance;
  const lines = [];
  for (const [index, row] of block.rows.entries()) {
    let budget = remaining;
    if (block.reserveEvidence && index === 0 && block.size > remaining) {
      // Reserve a whole address where possible, leaving most of the share for the answer.
      const address = block.rows.slice(1).find(({ size }) => size <= Math.floor(remaining / 3));
      if (address) budget -= address.size;
    }
    if (row.body && row.excerptBytes) {
      budget = Math.min(budget, Math.max(lineBytes(row.prefix) + 1 + byteLength(ELLIPSIS), row.excerptBytes));
    }
    let line = row.full;
    if (row.size > budget) {
      const proseBudget = budget - lineBytes(row.prefix) - 1;
      if (!row.body || proseBudget < byteLength(ELLIPSIS)) {
        count(counts, row.kind);
        continue;
      }
      line = `${row.prefix} ${clipProse(row.body, proseBudget)}`;
      count(counts, 'shortened prose');
    }
    lines.push(line);
    remaining -= lineBytes(line);
  }
  block.lines = lines;
  return allowance - remaining;
}

function fitTier(blocks, budget, counts) {
  const bySize = [...blocks].sort((a, b) => a.size - b.size);
  const grants = new Map();
  let unassigned = budget;
  for (const [index, block] of bySize.entries()) {
    // Let short blocks return their unused share before budgeting longer ones.
    const grant = Math.min(block.size, Math.floor(unassigned / (bySize.length - index)));
    grants.set(block, grant);
    unassigned -= grant;
  }
  for (const block of blocks) {
    const allowance = Math.min(block.size, grants.get(block) + unassigned);
    const used = fitBlock(block, allowance, counts);
    unassigned += grants.get(block) - used;
  }
  return unassigned;
}

function header(meta, omissions) {
  if (!meta) return 'Essence unavailable';
  return [['Verdict', meta.status], ['Role', meta.agent], ['Phase', meta.phase ?? 'unrecorded']]
    .map(([label, value]) => {
      const field = `${label}: ${terminalAtom(value)}`;
      if (byteLength(field) <= 1024) return field;
      count(omissions, label.toLowerCase());
      return `${label}: [omitted]`;
    }).join(' | ');
}

export function renderEssence({ meta, answer, questions = [], reportPath, problem }) {
  // The CLI prints one trailing newline. Charge it here, along with the header and locator.
  const forced = new Map();
  const head = [header(meta, forced), 'Essence, not the full report'];
  if (meta && !Object.hasOwn(meta, 'answer_sha256')) {
    head.push('No answer digest was recorded with the verdict.');
  }
  let tail = reportPath ? `Detailed report: ${terminalAtom(reportPath)}` : 'Detailed report: unavailable';
  // Give a long failure reason its own share so it cannot hide the answer or refusal.
  const facts = [
    { label: 'reason', text: meta?.status === RECORDED_STATUS.OK ? undefined : meta?.reason, kind: 'reason' },
    { label: 'Essence refused', text: problem, kind: 'diagnostic' },
  ].map((row) => ({ priority: 1, rows: [row] }));
  const blocks = [...facts, ...essenceContent(meta, answer, questions)]
    .map((block) => {
      const rows = block.rows.flatMap(prepareRow);
      return { ...block, rows, size: totalBytes(rows) };
    }).filter(({ size }) => size > 0);
  const headerBytes = head.reduce((total, line) => total + lineBytes(line), 0);
  if (headerBytes + lineBytes(tail) + totalBytes(blocks) <= ESSENCE_LIMIT && forced.size === 0) {
    return [...head, ...blocks.flatMap(({ rows }) => rows.map(({ full }) => full)), tail].join('\n');
  }

  // Reserve the largest possible counts before allocating any body text.
  const maximum = new Map(forced);
  for (const { rows } of blocks) {
    for (const row of rows) {
      count(maximum, row.kind);
      if (row.body) count(maximum, 'shortened prose');
    }
  }
  let budget = ESSENCE_LIMIT - headerBytes - lineBytes(tail) - lineBytes(omissionLine(maximum));
  if (budget < 0 && reportPath) {
    tail = 'Detailed report: [path omitted to fit the output limit]';
    count(forced, 'report path');
    count(maximum, 'report path');
    budget = ESSENCE_LIMIT - headerBytes - lineBytes(tail) - lineBytes(omissionLine(maximum));
  }
  const priorities = [...new Set(blocks.map(({ priority }) => priority))].sort((a, b) => a - b);
  for (const priority of priorities) {
    budget = fitTier(blocks.filter((block) => block.priority === priority), budget, forced);
  }
  const omissions = omissionLine(forced);
  return [...head, ...blocks.flatMap(({ lines }) => lines), ...(omissions ? [omissions] : []), tail].join('\n');
}
