import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyShellCall } from '../../src/home/lib/codex-host/shell-call.mjs';
import { SHELL_UNSAFE_SEQUENCES } from '../../src/home/lib/shell-unsafe.mjs';

const args = 'run --agent codex-scout --task-file /tmp/task.md';
const exact = `llm-bridge ${args}`;
const unrelated = { kind: 'unrelated' };
const run = taskFile => ({ kind: 'bridge-run', agent: 'codex-scout', taskFile });
const other = reason => ({ kind: 'bridge-other', reason });

const cases = [
  ['bare bridge name', exact, run('/tmp/task.md')],
  ['PowerShell call and quoted Windows paths', String.raw` & 'C:\Program Files\LLM-BRIDGE.CMD' run --agent codex-scout --task-file "C:\Job Files\task.md" `, run(String.raw`C:\Job Files\task.md`)],
  ['bare Windows paths', String.raw`C:\bin\llm-bridge.exe run --agent codex-scout --task-file D:\jobs\task.md`, run(String.raw`D:\jobs\task.md`)],
  ['relative Windows executable path', String.raw`bin\LLM-BRIDGE.CMD ` + args, run('/tmp/task.md')],
  ['drive-relative Windows executable path', `C:llm-bridge.exe ${args}`, run('/tmp/task.md')],
  ['POSIX executable path and quoted words', ' /opt/bin/llm-bridge "run" \'--agent\' "codex-scout" --task-file \'/tmp/job file.md\'\t', run('/tmp/job file.md')],
  ['Windows drive with forward slashes', './LLM-BRIDGE.Ps1 run --agent codex-scout --task-file D:/jobs/task.md', run('D:/jobs/task.md')],
  ['double quote escapes', String.raw`llm-bridge run --agent codex-scout --task-file "/tmp/a\"b\\c.md"`, run('/tmp/a"b\\c.md')],
  ['single quotes are literal', String.raw`llm-bridge run --agent codex-scout --task-file '/tmp/a\;*?.md'`, run(String.raw`/tmp/a\;*?.md`)],
  ['bare escapes', String.raw`llm-bridge run --agent codex-scout --task-file /tmp/a\ b\;c.md`, run('/tmp/a b;c.md')],
  ['grep pattern', 'grep llm-bridge notes.md', unrelated],
  ['quoted argument', 'echo "llm-bridge run"', unrelated],
  ['quoted separator', `echo '; ${exact}'`, unrelated],
  ['escaped separator', String.raw`echo \; llm-bridge run`, unrelated],
  ['comment', 'ls # llm-bridge run', unrelated],
  ['hash inside task file word', 'llm-bridge run --agent codex-scout --task-file /tmp/a#b.md', run('/tmp/a#b.md')],
  ['hash inside a word', `echo foo#bar; ${exact}`, other('compound')],
  ['unrelated command', 'git status', unrelated],
  ['whitespace only', ' \t ', unrelated],
  // raw argv: the shell string Codex hands the hook is the subject; an extra order flag must be refused.
  ['extra argument', `${exact} --slug x`, other('extra-arguments')],
  ['comment after an exact call', `${exact} # notes`, other('extra-arguments')],
  ['reordered flags', 'llm-bridge run --task-file /tmp/task.md --agent codex-scout', other('extra-arguments')],
  ['missing flag value', 'llm-bridge run --agent codex-scout --task-file', other('extra-arguments')],
  ['joined quote fragments', 'llm-bridge r"un" --agent codex-scout --task-file /tmp/task.md', other('extra-arguments')],
  ['semicolon after bridge', `${exact} ; rm -rf x`, other('compound')],
  ['and-list before bridge', `cd x && ${exact}`, other('compound')],
  ['or-list before bridge', `false || ${exact}`, other('compound')],
  ['pipeline before bridge', `cat x | ${exact}`, other('compound')],
  ['bridge after comment and newline', `ls # notes\r\n${exact}`, other('compound')],
  ['background command before bridge', `ls & ${exact}`, other('compound')],
  ['subshell', `(${exact})`, other('compound')],
  ['brace group', `{ ${exact}; }`, other('compound')],
  ['leading assignments', `VAR=value FLAGS="a b" ${exact}`, other('extra-arguments')],
  ['quoted assignment is an executable word', `"VAR=value" ${exact}`, unrelated],
  ['output redirection', `${exact} > out`, other('redirection')],
  ['input redirection', `${exact} < in`, other('redirection')],
  ['leading redirection', `> out ${exact}`, other('redirection')],
  ['leading file descriptor redirection', `2>&1 ${exact}`, other('redirection')],
  ['bridge name as redirect target', 'cat > llm-bridge', unrelated],
  ['bare expansion', 'llm-bridge run --agent codex-scout --task-file $HOME/t.md', other('expansion')],
  ['braced variable in executable path', '${HOME}/bin/' + exact, other('expansion')],
  ['quoted dollar', 'llm-bridge run --agent codex-scout --task-file "/tmp/$file"', other('expansion')],
  ['literal dollar conflicts with the admitted shape', "llm-bridge run --agent codex-scout --task-file '/tmp/$file'", other('expansion')],
  ['quoted backtick', 'llm-bridge run --agent codex-scout --task-file "/tmp/`file"', other('expansion')],
  ['quoted newline', 'llm-bridge run --agent codex-scout --task-file "/tmp/a\nb"', other('expansion')],
  ['node wrapper', `node ./bin/llm-bridge.mjs ${args}`, other('wrapper')],
  ['PowerShell wrapper', `powershell -Command "${exact}"`, other('wrapper')],
  ['cmd wrapper', `cmd /c ${exact}`, other('wrapper')],
  ['wrapper in a command list', `cd x && pwsh -Command "${exact}"`, other('wrapper')],
  ['wrapper adjacent to a different command', 'node script.mjs; grep llm-bridge notes.md', unrelated],
  ['wrapper with a partial name', 'node ./bin/my-llm-bridge.mjs', unrelated],
  ['direct run-admitted', 'llm-bridge run-admitted abc', other('run-admitted')],
  ['different subcommand', 'llm-bridge doctor', other('not-run')],
  ['relative task file', 'llm-bridge run --agent codex-scout --task-file task.md', other('relative-task-file')],
  ['drive-relative task file', 'llm-bridge run --agent codex-scout --task-file C:task.md', other('relative-task-file')],
  ['invalid agent', 'llm-bridge run --agent scout --task-file /tmp/task.md', other('bad-agent')],
  ['command substitution', `echo $(${exact})`, other('expansion')],
  ['backtick substitution', `echo \`${exact}\``, other('expansion')],
  ['bridge mention after substitution', 'echo $(date) llm-bridge run', unrelated],
  ['unterminated quote with bridge name', 'echo "llm-bridge run', other('expansion')],
  ['unterminated quote without bridge name', "echo 'git status", unrelated],
];

test('classifies shell calls and freezes every result', () => {
  for (const [label, command, expected] of cases) {
    const result = classifyShellCall(command);
    assert.deepEqual(result, expected, label);
    assert.equal(Object.isFrozen(result), true, label);
  }
});

test('uses supplied bridge names for direct calls, wrappers, and malformed input', () => {
  const options = { names: ['bridge-test'] };
  assert.deepEqual(classifyShellCall(`./BRIDGE-TEST.EXE ${args}`, options), run('/tmp/task.md'));
  assert.deepEqual(classifyShellCall('node ./bin/bridge-test.mjs', options), other('wrapper'));
  assert.deepEqual(classifyShellCall('echo "bridge-test', options), other('expansion'));
  assert.deepEqual(classifyShellCall(exact, options), unrelated);
});

test('recognizes the listed wrappers by executable basename', () => {
  for (const wrapper of ['node', 'npx', 'env', 'cmd', 'powershell', 'pwsh', 'bash', 'sh', 'start', 'call']) {
    assert.deepEqual(classifyShellCall(`./${wrapper.toUpperCase()}.EXE ${exact}`), other('wrapper'), wrapper);
  }
});

test('trailing shell syntax cannot leave an otherwise exact call admitted', () => {
  const sequences = [...SHELL_UNSAFE_SEQUENCES, '\n', '\r\n', '&', '<', '>', '$', '*', '?', '(', '{'];
  for (const sequence of sequences) {
    const command = `${exact} ${sequence}x`;
    assert.equal(classifyShellCall(command).kind, 'bridge-other', JSON.stringify(sequence));
  }
});
