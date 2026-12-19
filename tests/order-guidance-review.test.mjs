/** Exercises the OW-143 D4 review check on current files and on drift introduced in memory. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { GUIDANCE_FRAGMENTS } from '../src/home/lib/guidance-fragments.mjs';
import { ORDER_RULE_VIEWS } from '../src/home/lib/order-rule-views.mjs';
import {
  checkOrderGuidanceReview, REVIEW_TOPICS, reviewFailure, sourceDigest, watchedModuleIssues, WATCHED_MODULES,
} from './order-guidance-review.mjs';

const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');

function readSource(file) {
  try {
    return read(`../${file}`);
  } catch (error) {
    // Let OW-143 D4 name a removed file in the same diagnostic as other review drift.
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

const inputs = {
  record: JSON.parse(read('./fixtures/order-guidance-review.json')),
  views: ORDER_RULE_VIEWS,
  fragments: Object.fromEntries(Object.entries(GUIDANCE_FRAGMENTS).map(([name, text]) => [`fragment:${name}`, text])),
  topics: Object.fromEntries(REVIEW_TOPICS.map((topic) => [`topic:${topic}`, read(`../src/home/guidance/${topic}.md`)])),
  sources: Object.fromEntries(WATCHED_MODULES.map((file) => [file, readSource(file)])),
};

try {
  ({ ORDER_RULES: inputs.rules } = await import('../src/home/lib/order-rules.mjs'));
} catch (error) {
  // OW-143 D4 must report source drift even if the change prevents the catalogue from loading its arbiter policy.
  const issues = watchedModuleIssues(inputs);
  if (issues.length) throw reviewFailure(issues);
  throw error;
}

const call = 'fragment:call';
const ruleKey = 'dispatcher-call-shape';
const schema = 'src/home/lib/order-schema.mjs';
const continuation = 'src/home/lib/runner/continuation.mjs';
const next = 'topic:order-next';
const reviseRecord = (edit) => {
  const record = structuredClone(inputs.record);
  edit(record);
  return { ...inputs, record };
};

function failsReview(changed, ...diagnostics) {
  assert.throws(() => checkOrderGuidanceReview(changed), (error) => {
    for (const value of diagnostics) assert.ok(error.message.includes(value), error.message);
    assert.match(error.message, /Read the named text and enforcing code/);
    assert.match(error.message, /Correct the text or confirm it with a verbatim clause and a reason/);
    assert.match(error.message, /update tests\/fixtures\/order-guidance-review\.json in the same commit/);
    assert.match(error.message, /Changing only the digest is not a review/);
    return true;
  });
}

test('compact order prose has a current review against the catalogue and watched modules', () => {
  assert.doesNotThrow(() => checkOrderGuidanceReview(inputs));
});

test('changed catalogue wording names the fragment, rule, both texts and current prose', () => {
  const old = inputs.rules[ruleKey].rule;
  const changed = `${old} Catalogue edit.`;
  const rules = { ...inputs.rules, [ruleKey]: { ...inputs.rules[ruleKey], rule: changed } };
  failsReview({ ...inputs, rules }, `${call} (${ruleKey})`, `Old text: ${old}`,
    `New text: ${changed}`, `Current ${call}: ${inputs.fragments[call]}`);
});

test('a watched source change prints the new digest and all affected clauses', () => {
  const source = `${inputs.sources[continuation]}\n// Changed source.\n`;
  const entry = inputs.record.modules[continuation];
  assert.ok(entry.affects.includes(next));
  assert.ok(entry.affects.some((name) => name.startsWith('fragment:')));
  failsReview({ ...inputs, sources: { ...inputs.sources, [continuation]: source } },
    `Source changed for ${continuation}. New SHA-256: ${sourceDigest(source)}`,
    ...entry.affects.map((name) => `${name}: ${entry.reviews[name].clause}`));
});

test('LF and CRLF source text use the same digest and review', () => {
  const source = inputs.sources[schema].replace(/\r\n?/g, '\n');
  const crlf = source.replaceAll('\n', '\r\n');
  assert.notEqual(source, crlf);
  assert.equal(sourceDigest(crlf), sourceDigest(source));
  assert.doesNotThrow(() => checkOrderGuidanceReview({ ...inputs, sources: { ...inputs.sources, [schema]: crlf } }));
});

test('refreshing only a digest leaves a stale fragment clause invalid', () => {
  const name = 'fragment:order-identity';
  const clause = inputs.record.modules[schema].reviews[name].clause;
  const source = `${inputs.sources[schema]}\n// Changed grant policy.\n`;
  const changed = reviseRecord(({ modules }) => { modules[schema].sha256 = sourceDigest(source); });
  changed.sources = { ...inputs.sources, [schema]: source };
  changed.fragments = { ...inputs.fragments, [name]: inputs.fragments[name].replace(clause, 'Revised policy.') };
  failsReview(changed, `${schema} review for ${name} no longer quotes a verbatim clause`, clause);
});

test('a topic quote must still occur verbatim in the topic source', () => {
  const clause = inputs.record.modules[continuation].reviews[next].clause;
  const topics = { ...inputs.topics, [next]: inputs.topics[next].replace(/\r\n/g, '\n').replace(clause, 'Revised topic.') };
  failsReview({ ...inputs, topics }, `${continuation} review for ${next} no longer quotes a verbatim clause`, clause);
});

test('deleting a watched file or its baseline fails the review', () => {
  const sources = { ...inputs.sources };
  delete sources[schema];
  failsReview({ ...inputs, sources }, `Missing watched file ${schema}`);
  failsReview(reviseRecord(({ modules }) => { delete modules[schema]; }), `Missing review for watched module ${schema}`);
});

for (const name of ['fragment:unknown', 'topic:unknown']) {
  test(`a module review cannot refer to ${name}`, () => {
    failsReview(reviseRecord(({ modules }) => {
      const { affects, reviews } = modules[schema];
      affects.push(name);
      reviews[name] = { clause: 'Some clause.', reason: 'Some reason.' };
    }), `${schema} names unknown fragment or topic ${name}`);
  });
}

test('the fragment record rejects unknown and missing fragments', () => {
  failsReview(reviseRecord(({ fragments }) => {
    fragments['fragment:unknown'] = fragments[call];
    delete fragments[call];
  }), 'Unknown or orphaned fragment fragment:unknown', `Missing fragment review for ${call}`);
});

test('the fragment record rejects unknown, missing and misplaced catalogue keys', () => {
  failsReview(reviseRecord(({ fragments }) => {
    fragments[call]['unknown-rule'] = 'Unknown.';
    fragments[call]['retry-pass-identity'] = inputs.rules['retry-pass-identity'].rule;
    delete fragments[call][ruleKey];
  }), `${call} has unknown rule key unknown-rule`, `${call} has orphaned rule key retry-pass-identity`,
  `${call} is missing the reviewed text for ${ruleKey}`);
});

test('a module needs a review for each affected entry and has no orphaned reviews', () => {
  failsReview(reviseRecord(({ modules }) => {
    const entry = modules[continuation];
    entry.affects = entry.affects.filter((name) => name !== next);
    delete entry.reviews['fragment:continue'];
  }), `${continuation} has an orphaned review for ${next}`,
  `${continuation} review for fragment:continue is missing a clause`,
  `${continuation} review for fragment:continue is missing a reason`);
  failsReview(reviseRecord(({ modules }) => { modules['src/home/lib/orphan.mjs'] = modules[schema]; }),
    'Orphaned module review for src/home/lib/orphan.mjs');
});

for (const field of ['clause', 'reason']) {
  test(`an affected entry needs a non-blank ${field}`, () => {
    failsReview(reviseRecord(({ modules }) => {
      modules[continuation].reviews[next][field] = '  ';
    }), `${continuation} review for ${next} is missing a ${field}`);
  });
}
