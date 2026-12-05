import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  renderAdmittedCommand,
  renderAllowRule,
  wrapperPathProblem,
} from '../../src/home/lib/codex-host/admitted-command.mjs';
import { classifyShellCall } from '../../src/home/lib/codex-host/shell-call.mjs';
import { encodeLaunchAdmissionCapability } from '../../src/home/lib/launch-admission-format.mjs';

const posixPath = '/usr/local/bin/llm-bridge';
const windowsPath = 'C:/Users/777/AppData/Roaming/npm/llm-bridge.cmd';
const capability = encodeLaunchAdmissionCapability(Buffer.alloc(32, 7));

test('wrapperPathProblem accepts absolute paths that form one bare shell word', () => {
  const accepted = [
    posixPath,
    windowsPath,
    'c:/x/llm-bridge.ps1',
    '/a/b.c/_d-e',
    '/a/.../b',
    `/${'a'.repeat(1023)}`,
  ];
  for (const p of accepted) {
    assert.equal(wrapperPathProblem(p), null, JSON.stringify(p));
  }
});

test('wrapperPathProblem reports the reason an invalid path is refused', () => {
  const refused = [
    ['', 'empty'],
    [5, 'not-string'],
    ['llm-bridge', 'relative'],
    ['./x', 'relative'],
    ['C:llm-bridge', 'relative'],
    ['1:/x', 'relative'],
    ['C:\\npm\\llm-bridge.cmd', 'backslash'],
    ['/opt/my tools/llm-bridge', 'unsafe-character'],
    ["/opt/it's/x", 'unsafe-character'],
    ['/opt/"x"', 'unsafe-character'],
    ['/opt/$HOME/x', 'unsafe-character'],
    ['/opt/a&b', 'unsafe-character'],
    ['/opt/a;b', 'unsafe-character'],
    ['/opt/%PATH%/x', 'unsafe-character'],
    ['/opt/!x', 'unsafe-character'],
    ['/opt/ü/x', 'unsafe-character'],
    ['/opt/x\n', 'unsafe-character'],
    ['/opt/x:y', 'unsafe-character'],
    ['/opt/../x', 'dot-component'],
    ['/opt/./x', 'dot-component'],
    ['/opt//x', 'empty-component'],
    ['/opt/x/', 'empty-component'],
    ['/', 'empty-component'],
    ['C:/', 'empty-component'],
    ['//opt/x', 'empty-component'],
    [`/${'a'.repeat(1024)}`, 'too-long'],
  ];
  for (const [p, problem] of refused) {
    assert.equal(wrapperPathProblem(p), problem, JSON.stringify(p));
  }
});

test('renderAdmittedCommand produces three literal tokens and the classifier refuses direct use', () => {
  for (const p of [posixPath, windowsPath]) {
    const command = renderAdmittedCommand(p, capability);
    assert.equal(command, `${p} run-admitted ${capability}`);
    assert.deepEqual(command.split(' '), [p, 'run-admitted', capability]);
    assert.deepEqual(classifyShellCall(command), { kind: 'bridge-other', reason: 'run-admitted' });
  }
});

test('renderAdmittedCommand names invalid paths and capabilities in TypeErrors', () => {
  assert.throws(() => renderAdmittedCommand('/opt/my tools/x', capability), {
    name: 'TypeError',
    message: /unsafe-character/,
  });
  assert.throws(() => renderAdmittedCommand(posixPath, 'malformed'), {
    name: 'TypeError',
    message: /capability/,
  });
});

test('renderAllowRule emits the exact policy text for the literal wrapper path', () => {
  assert.equal(renderAllowRule(windowsPath), `prefix_rule(
    pattern = ["C:/Users/777/AppData/Roaming/npm/llm-bridge.cmd", "run-admitted"],
    decision = "allow",
    justification = "llm-bridge: run a launch the bridge's Codex hook admitted with a one-time capability (Plan_85 D23).",
)
`);
  assert.throws(() => renderAllowRule('C:llm-bridge'), {
    name: 'TypeError',
    message: /relative/,
  });
});
