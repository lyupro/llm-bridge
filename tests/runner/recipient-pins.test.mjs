import assert from 'node:assert/strict';
import test from 'node:test';
import { codexArgs, resumeArgs } from '../../src/home/lib/runner/codex-args.mjs';
import { competingRecipientOverrides, recipientPinArgs } from '../../src/home/lib/runner/recipient-pins.mjs';
import { loadRunEnv } from '../../src/home/lib/runner/run-env.mjs';

loadRunEnv();

const uuid = '12345678-1234-abcd-1234-123456789abc';
const pins = recipientPinArgs(uuid);

test('recipient pins bind OpenAI ChatGPT to the enrolled lowercase workspace UUID', () => {
  assert.deepEqual(pins, [
    '-c', 'model_provider=openai', '-c', 'forced_login_method=chatgpt',
    '-c', 'forced_chatgpt_workspace_id=12345678-1234-abcd-1234-123456789abc',
  ]);
  for (const invalid of [uuid.toUpperCase(), `${uuid} `, '1234', null, undefined]) {
    assert.throws(() => recipientPinArgs(invalid), TypeError);
  }
});

const shapes = {
  scout: (recipientPins) => codexArgs({ agent: 'codex-scout', repo: '/repo', models: {}, recipientPins }, '/run', true),
  build: (recipientPins) => codexArgs({ agent: 'codex-build', repo: '/repo', models: {}, recipientPins }, '/run', true),
  review: (recipientPins) => codexArgs({ agent: 'codex-review', repo: '/repo', models: {}, recipientPins }, '/run', true),
  resume: (recipientPins) => resumeArgs({
    agent: 'codex-scout', profile: { effort: 'high' }, threadId: uuid, runDir: '/run', isolationFlags: [], recipientPins,
  }),
};

for (const [shape, build] of Object.entries(shapes)) {
  test(`${shape} accepts exactly its reserved block and detects competing flags`, () => {
    const argv = build(pins);
    assert.deepEqual(competingRecipientOverrides(argv, pins), []);
    for (const extra of [['-c', 'openai_base_url=other'], ['--config', 'model_providers.x.base_url=other'], ['-p', 'work']]) {
      assert.deepEqual(competingRecipientOverrides([...argv, ...extra], pins), [argv.length]);
    }
    assert.deepEqual(competingRecipientOverrides([...argv, ...pins], pins), [argv.length, argv.length + 2, argv.length + 4]);
    assert.deepEqual(competingRecipientOverrides(build(), pins), [-1]);
  });
}

test('reports every reserved key and separate or attached config and profile flags', () => {
  const argv = [
    '--config=model_provider=other', '-cmodel_providers={}', '-c=model_providers.x={}',
    '--config', 'chatgpt_base_url=other', '-c', 'forced_login_method=api',
    '-c', 'forced_chatgpt_workspace_id=other', '-c', 'cli_auth_credentials_store=file',
    '--config=profile=other', '--profile', 'work', '--profile=other', '-pwork',
    '-c', 'model_providers_backup={}', '-c', 'unrelated="model_provider=other"',
    ...pins,
  ];
  assert.deepEqual(competingRecipientOverrides(argv, pins), [0, 1, 2, 3, 5, 7, 9, 11, 12, 14, 15]);
});

test('quoted TOML key segments name the same reserved keys', () => {
  const argv = [
    '-c', '"openai_base_url"=other', '-c', "'model_provider'=other", '-c', 'model_providers."x".base_url=other',
    '-c', ' "chatgpt_base_url" =other', '-c', '"model_reasoning_effort"=high',
    ...pins,
  ];
  assert.deepEqual(competingRecipientOverrides(argv, pins), [0, 2, 4, 6]);
});

test('a pin block beyond the options delimiter cannot bind a recipient', () => {
  assert.deepEqual(competingRecipientOverrides(['exec', '--', ...pins], pins), [-1]);
});
