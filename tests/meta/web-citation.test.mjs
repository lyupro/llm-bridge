/** Guards OW-112 D1 whole-item citation recognition and target extraction. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseWebCitation } from '../../src/home/lib/meta/web-citation.mjs';

const target = 'https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/windows-sandbox-rs/src/setup.rs#L175-L191';

test('bare URLs and complete Markdown links return their parsed target', () => {
  for (const [item, expected] of [
    [`  ${target}\n`, target],
    [`[Source](${target})`, target],
    [` [setup.rs:175–191 — home-relative paths](${target}) `, target],
    [`[https://label.example](${target})`, target],
    ['[Source [draft]](https://example.com/wiki/Topic_(draft))', 'https://example.com/wiki/Topic_(draft)'],
    [String.raw`[Source \[draft\]](HTTP://EXAMPLE.COM:8080/a%20b)`, 'http://example.com:8080/a%20b'],
    ['https://[::1]:8080/docs', 'https://[::1]:8080/docs'],
  ]) {
    assert.deepEqual(parseWebCitation(item), new URL(expected), item);
  }
});

test('invalid or partial citation items are never recognized', () => {
  for (const item of [
    `${target} with trailing prose`, `see ${target}`, `\`${target}\``,
    `[one](${target}) and [two](${target})`, `[one](${target})[two](${target})`,
    `[one](${target})extra`, `[${target}](ftp://example.com/docs)`, `[${target}](/docs)`,
    `[${target}][source]`, `[${target}]`, `[source](${target} "title")`,
    `[source](<${target}>)`, `[[inner](${target})](${target})`, `[source](${target}`,
    `[source\n\ncontinued](${target})`,
    'https:example.com/docs', 'https:///example.com/docs', 'https://exa\tmple.com/docs',
    'https://', 'ftp://example.com/docs', '/docs', '//example.com/docs', '', null,
  ]) {
    assert.equal(parseWebCitation(item), null, String(item));
  }
});
