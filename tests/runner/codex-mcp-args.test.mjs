/** Pins the Codex MCP argument and status contract without launching Codex. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCodexMcpArgs } from '../../src/home/lib/runner/codex-mcp-args.mjs';
import { unsafeForCmd } from '../../src/home/lib/runner/codex-spawn-spec.mjs';

test('builds one stably ordered override and omits the kept server', () => {
  const configured = ['with space', 'zeta', 'kept-disabled', 'a.dot', 'zeta', 'back\\slash'];
  const keep = ['kept-disabled', 'missing', 'absent', 'missing'];
  const expected = {
    args: ['-c', "mcp_servers={'a.dot'={enabled=false},'back\\slash'={enabled=false},'with space'={enabled=false},'zeta'={enabled=false}}"],
    unknownNames: ['absent', 'missing'],
    unpassableNames: [],
  };
  assert.deepEqual(buildCodexMcpArgs(configured, keep), expected);
  assert.deepEqual(buildCodexMcpArgs(configured.toReversed(), keep.toReversed()), expected);
  assert.equal(unsafeForCmd(expected.args), undefined);
});

test('excludes and reports names that cannot travel in a literal key through Windows', () => {
  const unpassable = ["a'b", 'b"c', 'c%d', 'd\0e', 'e\tf', 'f\ng', 'g\x7fh', 'h\x85i'];
  assert.deepEqual(buildCodexMcpArgs([...unpassable.toReversed(), 'passable'], []), {
    args: ['-c', "mcp_servers={'passable'={enabled=false}}"],
    unknownNames: [],
    unpassableNames: unpassable,
  });
  assert.deepEqual(buildCodexMcpArgs(['kept%'], ['kept%']), {
    args: [], unknownNames: [], unpassableNames: [],
  });
});

test('passes an empty quoted name and treats object property names as data', () => {
  assert.deepEqual(buildCodexMcpArgs(['constructor', '', '__proto__'], []), {
    args: ['-c', "mcp_servers={''={enabled=false},'__proto__'={enabled=false},'constructor'={enabled=false}}"],
    unknownNames: [],
    unpassableNames: [],
  });
});

test('emits no override when no server can be disabled', () => {
  assert.deepEqual(buildCodexMcpArgs(['kept', 'unpassable%'], ['kept', 'unknown']), {
    args: [], unknownNames: ['unknown'], unpassableNames: ['unpassable%'],
  });
  assert.deepEqual(buildCodexMcpArgs([], ['unknown']), {
    args: [], unknownNames: ['unknown'], unpassableNames: [],
  });
  assert.deepEqual(buildCodexMcpArgs('unavailable', ['unknown']), {
    args: [], unknownNames: [], unpassableNames: [],
  });
});

test('requires a keep list so a missing order value cannot disable all servers', () => {
  assert.throws(() => buildCodexMcpArgs(['browser']), TypeError);
  assert.throws(() => buildCodexMcpArgs(undefined, []), TypeError);
});
