import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CLI_NAMES } from '../../src/home/lib/cli-names.mjs';
import { DIAGNOSTICS } from '../../src/home/lib/order-diagnostics/cli-flags.mjs';
import { RUN_FLAGS } from '../../src/home/lib/runner/run-flags.mjs';

const ARGS_MODULE = new URL('../../src/home/lib/runner/args.mjs', import.meta.url);

function parseArgsInChild(argv) {
  const source = `import { parseArgs } from ${JSON.stringify(ARGS_MODULE.href)};
try { console.log(JSON.stringify(parseArgs(JSON.parse(process.env.CODEX_TEST_ARGV)))); }
catch (err) { process.exit(err.exitCode || 1); }`;
  // raw argv: isolate the parser to capture its refusal exit code and stderr.
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    encoding: 'utf8',
    env: { ...process.env, CODEX_TEST_ARGV: JSON.stringify(argv) },
  });
  return { code: out.status, stdout: out.stdout || '', stderr: out.stderr || '' };
}

test('the frozen run flag registry defines the transport contract in order', () => {
  assert.ok(Object.isFrozen(RUN_FLAGS));
  assert.deepEqual(RUN_FLAGS.map(({ name, boolean, shellChecked }) => [name, boolean, shellChecked]), [
    ['agent', false, true],
    ['task-file', false, true],
    ['no-wait', true, false],
  ]);
  for (const flag of RUN_FLAGS) {
    assert.ok(Object.isFrozen(flag), flag.name);
    assert.ok(typeof flag.summary === 'string' && flag.summary.trim(), flag.name);
  }
});

test('args and CLI flag diagnostics use the owners for names', () => {
  const source = readFileSync(ARGS_MODULE, 'utf8');
  for (const { name } of RUN_FLAGS) {
    for (const quote of ["'", '"']) {
      const literal = `${quote}${name}${quote}`;
      assert.ok(!source.includes(literal), `Duplicated flag name ${literal}`);
    }
  }

  const diagnosticsSource = readFileSync(
    new URL('../../src/home/lib/order-diagnostics/cli-flags.mjs', import.meta.url), 'utf8',
  );
  const literals = diagnosticsSource.match(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g) ?? [];
  for (const name of [...RUN_FLAGS.map((flag) => `--${flag.name}`), CLI_NAMES[0]]) {
    assert.ok(!literals.some((literal) => literal.includes(name)), `Duplicated name ${name} in CLI flag diagnostics`);
  }
});

test('unknown flag diagnostics preserve the exact order text without help', () => {
  assert.equal(
    DIAGNOSTICS['unknown-flag'].message({ name: 'bogus' }),
    'unknown flag --bogus: llm-bridge run takes only --agent, --task-file and --no-wait; ' +
      'the order belongs in the task-file header',
  );
});

test('parseArgs accepts the registered flags and returns the launch option', () => {
  const taskFile = resolve('task.md');
  const { code, stdout, stderr } = parseArgsInChild([
    '--agent', 'codex-scout', '--task-file', taskFile, '--no-wait',
  ]);
  assert.equal(code, 0, stderr);
  assert.deepEqual(JSON.parse(stdout), {
    agent: 'codex-scout',
    'task-file': taskFile,
    'no-wait': true,
    noWait: true,
  });
});

test('parseArgs refuses an unknown flag and a non-boolean value', () => {
  for (const [flags, refusal] of [
    [['--unknown'], /unknown flag --unknown:/],
    [['--no-wait', 'maybe'], /(?=.*--no-wait)(?=.*maybe)/],
  ]) {
    const { code, stderr } = parseArgsInChild(['--agent', 'codex-scout', ...flags]);
    assert.equal(code, 2, stderr);
    assert.match(stderr, new RegExp(`^run-codex: ${refusal.source}`));
  }
});
