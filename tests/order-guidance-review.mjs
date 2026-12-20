/** Checks the OW-143 D4 review record against the compact prose, catalogue and watched source. */
import { createHash } from 'node:crypto';

export const WATCHED_MODULES = Object.freeze([
  'src/home/lib/order-schema.mjs',
  'src/home/lib/order-values.mjs',
  'src/home/lib/task-header.mjs',
  'src/home/lib/dispatcher-call.mjs',
  'src/home/lib/meta/arbiter-policy.mjs',
  'src/home/lib/meta/arbiter-task.mjs',
  'src/home/lib/runner/continuation.mjs',
  'src/home/lib/runner/retry-admission.mjs',
]);
export const REVIEW_TOPICS = Object.freeze(['order-start', 'order-next']);

const lf = (text) => text.replace(/\r\n?/g, '\n');
const hasText = (value) => typeof value === 'string' && value.trim().length > 0;
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function sourceDigest(source) {
  return createHash('sha256').update(lf(source), 'utf8').digest('hex');
}

export function rulesByFragment(views) {
  const fragments = new Map();
  for (const [key, { start, next }] of views) {
    for (const name of new Set([start, next])) {
      if (!name?.startsWith('fragment:')) continue;
      if (!fragments.has(name)) fragments.set(name, new Set());
      fragments.get(name).add(key);
    }
  }
  return fragments;
}

function checkRules(record, rules, expected, fragments, issues) {
  for (const name of Object.keys(record)) {
    if (!expected.has(name)) issues.push(`Unknown or orphaned fragment ${name} in the record.`);
  }
  for (const name of Object.keys(fragments)) {
    if (!expected.has(name)) issues.push(`Orphaned fragment text ${name} is absent from the view map.`);
  }
  for (const [name, keys] of expected) {
    const prose = fragments[name];
    if (!hasText(prose)) issues.push(`Missing fragment text for ${name}.`);
    const reviewed = record[name];
    if (!isRecord(reviewed)) {
      issues.push(`Missing fragment review for ${name} (${[...keys].join(', ')}).`);
      continue;
    }
    for (const key of Object.keys(reviewed)) {
      if (!Object.hasOwn(rules, key)) issues.push(`${name} has unknown rule key ${key}.`);
      else if (!keys.has(key)) issues.push(`${name} has orphaned rule key ${key}.`);
    }
    for (const key of keys) {
      const current = Object.hasOwn(rules, key) ? rules[key].rule : undefined;
      if (!hasText(current)) issues.push(`${name} has no catalogue text for rule ${key}.`);
      else if (!Object.hasOwn(reviewed, key)) issues.push(`${name} is missing the reviewed text for ${key}.`);
      else if (reviewed[key] !== current) {
        issues.push([
          `Catalogue wording changed for ${name} (${key}).`,
          `Old text: ${reviewed[key]}`,
          `New text: ${current}`,
          `Current ${name}: ${prose}`,
        ].join('\n'));
      }
    }
  }
}

function checkModule(file, entry, source, prose, issues) {
  const missingSource = typeof source !== 'string';
  if (missingSource) issues.push(`Missing watched file ${file}.`);
  if (!isRecord(entry)) {
    issues.push(`Missing review for watched module ${file}.`);
    return;
  }
  const affected = new Set(Array.isArray(entry.affects) ? entry.affects : []);
  const reviews = isRecord(entry.reviews) ? entry.reviews : {};
  if (!affected.size) issues.push(`${file} needs affected fragments or topics.`);
  if (affected.size && affected.size !== entry.affects.length) issues.push(`${file} lists duplicate affected entries.`);
  for (const name of Object.keys(reviews)) {
    if (!affected.has(name)) issues.push(`${file} has an orphaned review for ${name}.`);
  }
  for (const name of affected) {
    if (!prose.has(name)) issues.push(`${file} names unknown fragment or topic ${name}.`);
    const { clause, reason } = Object.hasOwn(reviews, name) ? reviews[name] ?? {} : {};
    if (!hasText(clause)) issues.push(`${file} review for ${name} is missing a clause.`);
    if (!hasText(reason)) issues.push(`${file} review for ${name} is missing a reason.`);
    if (hasText(clause) && hasText(prose.get(name)) && !lf(prose.get(name)).includes(clause)) {
      issues.push(`${file} review for ${name} no longer quotes a verbatim clause: ${clause}`);
    }
  }
  if (missingSource) return;
  const digest = sourceDigest(source);
  if (entry.sha256 !== digest) {
    const entries = [...affected].map((name) => `- ${name}: ${reviews[name]?.clause ?? '(no recorded clause)'}`);
    issues.push([`Source changed for ${file}. New SHA-256: ${digest}`, ...entries].join('\n'));
  }
}

export function reviewFailure(issues) {
  return new Error([...issues,
    'Read the named text and enforcing code. Correct the text or confirm it with a verbatim clause and a reason,',
    'then update tests/fixtures/order-guidance-review.json in the same commit.',
    'Changing only the digest is not a review.',
  ].join('\n'));
}

export function watchedModuleIssues({ record, fragments, topics, sources }) {
  const issues = [];
  // OW-143 D4 uses the topic source so a quote cannot be satisfied by an expanded fragment.
  const prose = new Map(Object.entries(fragments));
  for (const topic of REVIEW_TOPICS) {
    const name = `topic:${topic}`;
    if (!hasText(topics[name])) issues.push(`Missing topic text for ${name}.`);
    prose.set(name, topics[name]);
  }
  if (!isRecord(record?.modules)) issues.push('Missing modules in the review record.');
  else {
    for (const file of Object.keys(record.modules)) {
      if (!WATCHED_MODULES.includes(file)) issues.push(`Orphaned module review for ${file}.`);
    }
    for (const file of WATCHED_MODULES) checkModule(file, record.modules[file], sources[file], prose, issues);
  }
  return issues;
}

export function checkOrderGuidanceReview(inputs) {
  const { record, views, rules, fragments } = inputs;
  const issues = [];
  if (!isRecord(record?.fragments)) issues.push('Missing fragments in the review record.');
  else checkRules(record.fragments, rules, rulesByFragment(views), fragments, issues);
  issues.push(...watchedModuleIssues(inputs));
  if (issues.length) throw reviewFailure(issues);
}
