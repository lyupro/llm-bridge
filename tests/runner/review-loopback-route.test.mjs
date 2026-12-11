import assert from 'node:assert/strict';
import test from 'node:test';
import { codexArgs, resumeArgs } from '../../src/home/lib/runner/codex-args.mjs';
import { recipientPinArgs } from '../../src/home/lib/runner/recipient-pins.mjs';
import { observerProviderArgs, routeThroughObserver } from '../../src/home/lib/runner/review-loopback-route.mjs';

const port = 43210;
const upstream = 'https://review.example.test/backend-api';
const workspaceUuid = '12345678-1234-abcd-1234-123456789abc';
const threadId = '12345678-1234-abcd-1234-987654321abc';
const profile = { model: 'review-model', effort: 'high', speed: 'fast' };
const expectedBlock = [
  '-c', 'model_provider=llmbridge',
  '-c', 'model_providers.llmbridge.name=llmbridge',
  '-c', 'model_providers.llmbridge.base_url=http://127.0.0.1:43210',
  '-c', 'model_providers.llmbridge.wire_api=responses',
  '-c', 'model_providers.llmbridge.requires_openai_auth=true',
  '-c', 'model_providers.llmbridge.supports_websockets=false',
  '-c', 'features.enable_request_compression=false',
];
const expectedPinnedBlock = [
  ...expectedBlock,
  '-c', 'forced_login_method=chatgpt',
  '-c', 'forced_chatgpt_workspace_id=12345678-1234-abcd-1234-123456789abc',
];

function route(args) {
  return routeThroughObserver({ args, upstream, port });
}

test('builds the exact D50 provider block with and without recipient pins', () => {
  assert.deepEqual(observerProviderArgs({ port }), expectedBlock);
  assert.deepEqual(observerProviderArgs({ port, pins: { workspaceUuid } }), expectedPinnedBlock);
  for (const boundary of [1, 65535]) {
    assert.ok(observerProviderArgs({ port: boundary }).includes(`model_providers.llmbridge.base_url=http://127.0.0.1:${boundary}`));
  }
});

test('invalid ports and workspace UUIDs produce fixed errors', () => {
  for (const invalid of [undefined, null, 0, -1, 65536, 1.5, '43210', NaN, Infinity]) {
    assert.throws(() => observerProviderArgs({ port: invalid }), { code: 'EREVIEW_OBSERVER_PORT', message: 'EREVIEW_OBSERVER_PORT' });
  }
  assert.throws(() => observerProviderArgs({ port, pins: { workspaceUuid: 'private value' } }),
    { code: 'EREVIEW_OBSERVER_PINS', message: 'EREVIEW_OBSERVER_PINS' });
});

const shapes = {
  fresh: (recipientPins) => codexArgs({ agent: 'codex-review', repo: '/repo', recipientPins }, '/run', true, profile, []),
  resume: (recipientPins) => resumeArgs({
    agent: 'codex-review', profile, threadId, runDir: '/run', isolationFlags: [], recipientPins,
  }),
};

for (const [shape, build] of Object.entries(shapes)) {
  test(`${shape} inserts the observer block before stdin and preserves the D47 pair`, () => {
    const args = Object.freeze(build());
    const result = route(args);
    assert.notEqual(result, args);
    assert.deepEqual(args, build());
    const d47 = result.indexOf("features.code_mode.direct_only_tool_namespaces=['functions']");
    assert.ok(d47 > 0);
    assert.equal(result[d47 - 1], '-c');
    assert.deepEqual(result, [...args.slice(0, -1), ...expectedBlock, '-']);
    assert.ok(result.every((arg) => !arg.includes(upstream)));
  });

  test(`${shape} replaces the canonical pin block and keeps both forced settings`, () => {
    const args = Object.freeze(build(recipientPinArgs(workspaceUuid)));
    assert.deepEqual(route(args), [...build().slice(0, -1), ...expectedPinnedBlock, '-']);
    assert.deepEqual(args, build(recipientPinArgs(workspaceUuid)));
  });
}

test('refuses competing provider and compression overrides in config and profile flag spellings', () => {
  for (const override of [
    ['-c', 'model_provider=openai'],
    ['-c', 'model_providers.other.base_url=private'],
    ['-c', '"openai_base_url"=private'],
    ['--config=chatgpt_base_url=private'],
    ['-cforced_login_method=chatgpt'],
    ['-c=forced_chatgpt_workspace_id=private'],
    ['--config', 'profile=private'],
    ['-p', 'private'], ['-pprivate'], ['--profile', 'private'], ['--profile=private'],
    ['-c', 'features.enable_request_compression=true'],
    ['--config="features" . \'enable_request_compression\' = true'],
    ['-cfeatures.enable_request_compression=true'],
    ['-c=features.enable_request_compression=true'],
  ]) {
    for (const pins of [[], recipientPinArgs(workspaceUuid)]) {
      assert.throws(() => route(['exec', ...pins, ...override, '-']),
        { code: 'EREVIEW_OBSERVER_OVERRIDE', message: 'EREVIEW_OBSERVER_OVERRIDE' });
    }
  }
});

test('rejects repeated or noncanonical pin blocks', () => {
  const pins = recipientPinArgs(workspaceUuid);
  for (const overrides of [
    [...pins, ...pins],
    [...pins.slice(0, -1), 'forced_chatgpt_workspace_id=private'],
    [...pins.slice(2), ...pins.slice(0, 2)],
  ]) {
    assert.throws(() => route(['exec', ...overrides, '-']), { code: 'EREVIEW_OBSERVER_OVERRIDE' });
  }
});

test('preserves unrelated config keys and values', () => {
  const args = ['exec', '-c', 'features.other=true', '--config=features.enable_request_compression_backup=true',
    '-c', 'other="model_provider=openai"', '-'];
  assert.deepEqual(route(args), [...args.slice(0, -1), ...expectedBlock, '-']);
});

test('requires a final stdin marker that still allows options before it', () => {
  for (const args of [[], ['exec'], ['exec', '-', 'private'], ['exec', '--', '-']]) {
    assert.throws(() => route(args), { code: 'EREVIEW_OBSERVER_STDIN', message: 'EREVIEW_OBSERVER_STDIN' });
  }
});

test('revalidates the upstream without exposing the rejected URL', () => {
  for (const invalid of [undefined, 'http://review.example.test', 'https://user:private@review.example.test',
    'https://review.example.test/?', 'https://review.example.test/#']) {
    assert.throws(() => routeThroughObserver({ args: ['exec', '-'], upstream: invalid, port }),
      { code: 'EREVIEW_OBSERVER_UPSTREAM', message: 'EREVIEW_OBSERVER_UPSTREAM' });
  }
});
