/** Exercises personal MCP discovery against disposable Codex homes. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readCodexMcpNames } from '../../src/home/lib/runner/codex-mcp-names.mjs';
import { buildCodexMcpArgs } from '../../src/home/lib/runner/codex-mcp-args.mjs';
import { makeTempTree } from '../temp-tree.mjs';

function fixture(source) {
  const home = makeTempTree('codex-mcp-names-');
  const file = path.join(home, 'config.toml');
  if (source !== undefined) fs.writeFileSync(file, source, 'utf8');
  return { home, file, read: () => readCodexMcpNames({ env: { CODEX_HOME: home } }) };
}

test('reads only direct MCP tables with bare, basic and literal names', () => {
  const { read } = fixture([
    '[mcp_servers]',
    '[mcp_servers.bare-name_2]',
    'enabled = false',
    '  [ mcp_servers . "browser.with a space" ] # personal setting',
    'url = "http://example.test/"',
    "\t[mcp_servers.'literal#name[=]']",
    String.raw`[mcp_servers.'literal\backslash']`,
    "[mcp_servers.'']",
    '[mcp_servers.bare-name_2.env]',
    'SECRET = "value"',
    '[mcp_servers.implicit.env]',
    'KEY = "value"',
    '[[mcp_servers.implicit.nested]]',
    '[profiles.test.mcp_servers.foreign]',
    'command = "test"',
    '[notes]',
    'mcp_servers = { foreign = true }',
  ].join('\n'));
  assert.deepEqual(read(), ['bare-name_2', 'browser.with a space', 'literal#name[=]', 'literal\\backslash', '']);
});

test('ignores header-shaped text in comments, multiline strings and multiline arrays', () => {
  const { read } = fixture([
    '  # [mcp_servers.comment] [ ] """',
    'basic = """',
    '[mcp_servers.basic_decoy]',
    String.raw`Escaped delimiter: \"""`,
    '[mcp_servers.after_escaped_delimiter]',
    'four closing quotes"""" # [mcp_servers.trailing_comment]',
    "literal = '''",
    '[mcp_servers.literal_decoy]',
    "five closing quotes'''''",
    'array = [',
    '  # [mcp_servers.array_comment] ]',
    `  ["[mcp_servers.array_string]", '''`,
    '[mcp_servers.array_multiline_string]',
    "'''],",
    '  { note = "[mcp_servers.inline_string]" },',
    '  ["mcp_servers.array_bracket_line"]',
    ']',
    '[mcp_servers.real]',
  ].join('\n'));
  assert.deepEqual(read(), ['real']);
});

test('reads UTF-8 names with a BOM, CRLF and no newline at end of file', () => {
  const { read } = fixture('\uFEFF# comment\r\n[mcp_servers."outil café"]\r\n[mcp_servers.final]');
  assert.deepEqual(read(), ['outil café', 'final']);
});

for (const [description, source] of [
  ['inline table', 'mcp_servers = { other = { command = "tool" } }'],
  ['dotted assignment', 'mcp_servers.other.command = "tool"'],
  ['quoted dotted assignment', '"mcp_servers" . \'other\'.command = "tool"'],
  ['dotted assignment with an escaped namespace', String.raw`"mcp\u005fservers".other.command = "tool"`],
  ['inline table under the namespace', '[mcp_servers]\nother = { command = "tool" }'],
  ['dotted assignment under the namespace', '[mcp_servers]\nother.command = "tool"'],
  ['server array of tables', '[[mcp_servers.other]]'],
  ['namespace array of tables', '[[mcp_servers]]'],
  ['quoted namespace on a server table', "['mcp_servers'.other]"],
  ['escaped namespace on a server table', String.raw`["\U0000006dcp_servers".other]`],
  ['Unicode escape in a server name', String.raw`[mcp_servers."oth\u0065r"]`],
  ['escaped quote in a server name', String.raw`[mcp_servers."oth\"er"]`],
  ['escape in a deeper server name', String.raw`[mcp_servers."oth\u0065r".env]`],
  ['unterminated name', '[mcp_servers."bad]\n[mcp_servers.possible]'],
  ['unterminated basic value', '[mcp_servers.first]\nx = "unfinished\n[mcp_servers.possible]'],
  ['unterminated single-line value after an escaped newline', 'x = "unfinished\\\n[mcp_servers.possible]'],
  ['unterminated literal value', "[mcp_servers.first]\nx = 'unfinished"],
  ['unterminated multiline basic value', 'x = """unfinished\n[mcp_servers.possible]'],
  ['unterminated multiline literal value', "x = '''unfinished\n[mcp_servers.possible]"],
  ['unterminated array', 'x = [\n  "unfinished array"\n[mcp_servers.possible]'],
  ['extra tokens after a header', '[mcp_servers.possible] extra'],
]) {
  test(`returns unavailable for ${description}`, () => {
    assert.equal(fixture(source).read(), 'unavailable');
  });
}

test('discards earlier names when a later server uses an unsupported spelling', () => {
  const { read } = fixture('[mcp_servers.first]\n[mcp_servers]\nother.command = "tool"');
  assert.equal(read(), 'unavailable');
});

test('treats a missing config or an empty MCP table as an empty list', () => {
  assert.deepEqual(fixture().read(), []);
  assert.deepEqual(fixture('[mcp_servers]').read(), []);
});

test('uses the resolver fallback under a temporary user home', () => {
  const { home } = fixture();
  const fallback = path.join(home, '.codex');
  fs.mkdirSync(fallback);
  fs.writeFileSync(path.join(fallback, 'config.toml'), '[mcp_servers.local]', 'utf8');
  assert.deepEqual(readCodexMcpNames({ env: {}, homedir: home }), ['local']);
});

test('refuses relative Codex homes', () => {
  const { home } = fixture();
  const relatives = ['relative-codex-home', '.'];
  if (process.platform === 'win32') relatives.push('\\relative-codex-home', 'C:relative-codex-home');
  for (const CODEX_HOME of relatives) {
    assert.equal(readCodexMcpNames({ env: { CODEX_HOME }, homedir: home }), 'unavailable');
  }
});

test('returns unavailable for an unreadable config and invalid UTF-8', () => {
  const directory = fixture();
  fs.mkdirSync(directory.file);
  assert.equal(directory.read(), 'unavailable');
  const invalid = fixture();
  fs.writeFileSync(invalid.file, Buffer.from([0xc3, 0x28]));
  assert.equal(invalid.read(), 'unavailable');
});

test('uses one immutable snapshot per effective config path in the process', () => {
  for (const [source, expected] of [
    ['[mcp_servers.original]', ['original']],
    [undefined, []],
    ['mcp_servers = {}', 'unavailable'],
  ]) {
    const { file, read } = fixture(source);
    const first = read();
    assert.deepEqual(first, expected);
    if (Array.isArray(first)) assert.ok(Object.isFrozen(first));
    fs.writeFileSync(file, '[mcp_servers.changed]', 'utf8');
    assert.strictEqual(read(), first);
  }
});

test('a personal value never reaches results, arguments, status data or artifacts', () => {
  const secret = 'fixture-secret-7bf4c037';
  for (const [secondHeader, expected] of [
    ['[mcp_servers."100% private"]', ['browser', '100% private']],
    ['[mcp_servers."unterminated]', 'unavailable'],
  ]) {
    const source = `[mcp_servers.browser]\ncommand = "tool"\n[mcp_servers.browser.env]\nTOKEN = "${secret}"\n${secondHeader}`;
    const { file, home, read } = fixture(source);
    const names = read();
    const result = buildCodexMcpArgs(names, ['missing']);
    const status = `Unknown: ${result.unknownNames.join(', ')}\nCannot disable: ${result.unpassableNames.join(', ')}`;
    for (const output of [JSON.stringify(names), JSON.stringify(result), status]) {
      assert.equal(output.includes(secret), false, 'personal value escaped the reader');
    }
    assert.deepEqual(names, expected);
    assert.deepEqual(fs.readdirSync(home), ['config.toml']);
    assert.equal(fs.readFileSync(file, 'utf8') === source, true, 'personal configuration was modified');
  }
});
