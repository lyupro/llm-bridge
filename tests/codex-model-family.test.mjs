/** Guards numeric family resolution in OW-094 D1 and listed-only eligibility in Plan_56 D2. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { CodexModelFamilyError, selectFamilyModel } from '../src/home/lib/codex-model-family.mjs';

function catalogueRow(slug, hidden = false) {
  return { slug, hidden, supportedReasoningLevels: ['high'], serviceTiers: [] };
}

test('orders each version component numerically and treats missing trailing components as zero', () => {
  for (const [newer, older] of [['6.10', '6.2'], ['6.2', '6.1'], ['6.1', '6'], ['6', '5.6'], ['6.0.1', '6']]) {
    const rows = [catalogueRow(`gpt-${older}-sol`), catalogueRow(`gpt-${newer}-sol`)];
    assert.equal(selectFamilyModel(rows, 'sol').slug, `gpt-${newer}-sol`);
  }
});

test('selects 6.10 over 6.9, which a lexical comparison would reverse', () => {
  const rows = [catalogueRow('gpt-6.10-sol'), catalogueRow('gpt-6.9-sol')];
  assert.equal(selectFamilyModel(rows, 'sol').slug, 'gpt-6.10-sol');
});

test('compares decimal integers beyond the safe number range exactly', () => {
  const rows = [catalogueRow('gpt-6.9007199254740992-sol'), catalogueRow('gpt-6.9007199254740993-sol')];
  assert.equal(selectFamilyModel(rows, 'sol').slug, 'gpt-6.9007199254740993-sol');
});

test('requires the whole slug to match the versioned family', () => {
  const rows = [
    'gpt-6.2-solar', 'gpt-6.2-sol-mini', 'prefix-gpt-6.2-sol', 'gpt-6.2-sol\n',
    'gpt-6..2-sol', 'gpt-6.-sol', 'gpt--sol', 'gpt-6.2a-sol', 'gpt-6.2-astra',
  ].map((slug) => catalogueRow(slug));
  assert.throws(() => selectFamilyModel(rows, 'sol'), {
    code: 'no-listed-member', message: /\bsol\b/,
  });
});

test('ignores hidden members even if newer or tied and returns the original listed row', () => {
  const row = Object.freeze({
    slug: 'gpt-6.2-astra', hidden: false,
    supportedReasoningLevels: ['high', 'xhigh'],
    serviceTiers: [{ id: 'fast', description: 'Fast tier' }],
  });
  const rows = Object.freeze([
    catalogueRow('gpt-6.10-astra', true), row, catalogueRow('gpt-6.2.0-astra', true),
  ]);
  const selected = selectFamilyModel(rows, 'astra');
  assert.equal(selected.slug, row.slug);
  assert.strictEqual(selected.row, row);
});

test('names the family and its hidden members when none is listed', () => {
  const rows = [catalogueRow('gpt-6.2-sol', true), catalogueRow('gpt-6-sol', true), catalogueRow('gpt-6.2-astra', true)];
  assert.throws(() => selectFamilyModel(rows, 'sol'), (error) => {
    assert.ok(error instanceof CodexModelFamilyError);
    assert.equal(error.code, 'no-listed-member');
    assert.match(error.message, /family sol\b/);
    assert.match(error.message, /gpt-6\.2-sol\b/);
    assert.match(error.message, /gpt-6-sol\b/);
    assert.doesNotMatch(error.message, /astra/);
    return true;
  });
  assert.throws(() => selectFamilyModel([], 'sol'), { code: 'no-listed-member', message: /\bsol\b/ });
});

test('refuses ties at the newest listed version and names every tied slug', () => {
  const rows = [
    catalogueRow('gpt-6-sol'), catalogueRow('gpt-5.6-sol'),
    catalogueRow('gpt-6.0-sol'), catalogueRow('gpt-6.0.0-sol'),
  ];
  assert.throws(() => selectFamilyModel(rows, 'sol'), (error) => {
    assert.equal(error.code, 'ambiguous-version');
    for (const { slug } of [rows[0], rows[2], rows[3]]) assert.ok(error.message.includes(slug), slug);
    assert.doesNotMatch(error.message, /gpt-5\.6-sol/);
    return true;
  });
  assert.equal(selectFamilyModel([...rows, catalogueRow('gpt-6.1-sol')], 'sol').slug, 'gpt-6.1-sol');
});

test('refuses a missing family or any value other than a lowercase ASCII word', () => {
  assert.throws(() => selectFamilyModel([]), { code: 'invalid-family' });
  for (const family of ['', 'Sol', 'SOL', 'sol2', 'sol-mini', ' sol', 'sol\n', 'sól', null, 42]) {
    assert.throws(() => selectFamilyModel([], family), { code: 'invalid-family' }, JSON.stringify(family));
  }
});
