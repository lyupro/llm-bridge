import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createManifest } from '../../scripts/release-check/host-tool-opencode-spend-ledger.mjs';
import {
  casePolicyReasons, createCasePolicy, judgeRequest,
} from '../../scripts/release-check/host-tool-opencode-spend-policy.mjs';

const manifestInput = {
  runId: 'case-policy-test',
  destination: 'http://127.0.0.1:12345',
  models: { 'test-model': { maxInputTokens: 10, maxOutputTokens: 100 } },
  prices: { 'test-model': { inputMicrosPerMillion: 100_000, outputMicrosPerMillion: 300_000 } },
  maxRequests: 5,
  maxCostMicros: 100,
};
const manifest = createManifest(manifestInput);
const policyInput = {
  manifestDigest: manifest.digest,
  model: 'test-model',
  thinking: { type: 'enabled', budget_tokens: 8 },
  effort: 'medium',
  toolName: 'run',
  titlePrefix: 'You name conversations',
};
const policy = createCasePolicy(policyInput);
const titlePrompt = `${policy.titlePrefix} briefly.`;
const toolUseId = 'toolu_probe_1';
const issued = Object.freeze({ issuedToolUseIds: Object.freeze([toolUseId]) });
const unissued = Object.freeze({ issuedToolUseIds: Object.freeze([]) });

function mainBody(overrides) {
  return {
    model: policy.model,
    max_tokens: 40,
    stream: true,
    thinking: policy.thinking,
    output_config: { effort: policy.effort },
    system: 'Use the proposed tool.',
    tools: [{ name: policy.toolName, input_schema: { type: 'object' } }],
    messages: [{ role: 'user', content: 'Start the probe.' }],
    ...overrides,
  };
}

function wire(body, overrides) {
  return {
    method: 'POST',
    target: '/v1/messages',
    bodyBytes: Buffer.from(JSON.stringify(body), 'utf8'),
    ...overrides,
  };
}

function assistant(id) {
  return { role: 'assistant', content: [{ type: 'tool_use', id, name: policy.toolName, input: {} }] };
}

function toolResult(id) {
  return { type: 'tool_result', tool_use_id: id, content: 'Probe completed.' };
}

function classify(body, state = unissued) {
  return judgeRequest(policy, manifest, wire(body), state);
}

function expectKind(result, kind) {
  assert.deepEqual(result, { ok: true, kind });
  assert.ok(Object.isFrozen(result));
}

function expectReason(result, reason) {
  assert.deepEqual(result, { ok: false, reason });
  assert.ok(Object.isFrozen(result));
  assert.ok(casePolicyReasons.includes(reason));
}

test('policy requires each declared field and rejects all unknown fields', () => {
  for (const field of Object.keys(policyInput)) {
    const { [field]: omitted, ...missing } = policyInput;
    assert.throws(() => createCasePolicy(missing), TypeError, field);
  }
  for (const input of [undefined, null, [], { ...policyInput, extra: true },
    { ...policyInput, [Symbol('extra')]: true }]) {
    assert.throws(() => createCasePolicy(input), TypeError);
  }
});

test('policy rejects malformed manifest digests, strings and thinking', () => {
  const invalidFields = {
    manifestDigest: [1, null, 'a'.repeat(63), 'a'.repeat(65), 'z'.repeat(64)],
    model: ['', 1, null],
    effort: ['', 1, undefined],
    toolName: ['', 1, null],
    titlePrefix: ['', 1, null],
    thinking: [undefined, [], 'enabled', {}, { type: 1 }, { budget_tokens: 8 },
      { type: 'enabled', display: 'summarized' },
      { type: 'enabled', budget_tokens: 8, display: 'summarized' },
      { type: 'enabled', [Symbol('extra')]: true },
      ...[undefined, 0, -1, 1.5, '8', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]
        .map((budget_tokens) => ({ type: 'enabled', budget_tokens }))],
  };
  for (const [field, values] of Object.entries(invalidFields)) {
    for (const value of values) {
      assert.throws(() => createCasePolicy({ ...policyInput, [field]: value }), TypeError, field);
    }
  }
});

test('policy digest hashes canonical JSON and binds every field of a frozen snapshot', () => {
  const reordered = Object.fromEntries(Object.entries({
    ...policyInput, thinking: { budget_tokens: 8, type: 'enabled' },
  }).reverse());
  const expectedDigest = createHash('sha256').update(JSON.stringify(policyInput)).digest('hex');
  assert.equal(policy.digest, expectedDigest);
  assert.deepEqual(createCasePolicy(reordered), policy);
  assert.ok(Object.isFrozen(policy));
  assert.ok(Object.isFrozen(policy.thinking));
  reordered.thinking.budget_tokens = 20;
  assert.equal(policy.thinking.budget_tokens, 8);

  for (const change of [
    { manifestDigest: createManifest({ ...manifestInput, maxRequests: 6 }).digest },
    { model: 'other-model' }, { thinking: { ...policy.thinking, type: 'adaptive' } },
    { thinking: { ...policy.thinking, budget_tokens: 9 } }, { thinking: { type: 'enabled' } },
    { thinking: null }, { effort: 'high' }, { effort: null }, { toolName: 'other-tool' },
    { titlePrefix: 'Name this conversation' },
  ]) {
    assert.notEqual(createCasePolicy({ ...policyInput, ...change }).digest, policy.digest);
  }
});

test('the frozen reason whitelist has exactly the public denial codes', () => {
  assert.ok(Object.isFrozen(casePolicyReasons));
  assert.deepEqual([...casePolicyReasons].sort(), [
    'body-invalid', 'continuation-invalid', 'method-invalid', 'model-invalid', 'policy-manifest-mismatch',
    'target-invalid', 'title-continuation', 'title-tools', 'tools-invalid', 'variant-invalid',
  ]);
});

test('the judge binds policy to manifest, requires POST and checks the raw target path', () => {
  const otherManifest = createManifest({ ...manifestInput, maxRequests: 6 });
  expectReason(judgeRequest(policy, otherManifest, wire(mainBody()), unissued), 'policy-manifest-mismatch');
  for (const method of ['GET', 'post', undefined]) {
    expectReason(judgeRequest(policy, manifest, wire(mainBody(), { method }), unissued), 'method-invalid');
  }
  for (const target of ['/v1/messages/', '/v1/%6dessages', '/v1/./messages', '/v1/messages#x',
    'http://127.0.0.1:12345/v1/messages', '/v1?path=/v1/messages', undefined]) {
    expectReason(judgeRequest(policy, manifest, wire(mainBody(), { target }), unissued), 'target-invalid');
  }
  expectKind(judgeRequest(policy, manifest, wire(mainBody(), { target: '/v1/messages?beta=true&x=%3f' }), unissued),
    'tool-turn');
});

test('body requires valid UTF-8 JSON, explicit streaming and unique top-level billing keys', () => {
  const source = JSON.stringify(mainBody());
  for (const bodyBytes of [
    source, Buffer.from([0xff]), ...['{', 'null', '[]', '1',
      JSON.stringify(mainBody({ stream: false })), JSON.stringify(mainBody({ stream: 'true' })),
      JSON.stringify(mainBody({ stream: undefined })),
      source.replace('{', '{"model":"other-model",'),
      source.replace('{', '{"max_tok\\u0065ns" :1,'),
    ].map((text) => Buffer.from(text, 'utf8')),
  ]) {
    expectReason(judgeRequest(policy, manifest, wire(mainBody(), { bodyBytes }), unissued), 'body-invalid');
  }
  const nested = source.replace('{', String.raw`{"extra":{"model":1,"model":2,"max_tokens":3},"text":"{[\"model\":0]}",`);
  expectKind(judgeRequest(policy, manifest, wire(mainBody(), { bodyBytes: Buffer.from(nested, 'utf8') }), unissued),
    'tool-turn');
});

test('model and variant must match exactly on the governed fields', () => {
  for (const model of ['other-model', undefined, 1]) {
    expectReason(classify(mainBody({ model })), 'model-invalid');
  }
  for (const thinking of [undefined, null, [], { type: 'enabled' }, { budget_tokens: 8 },
    { type: 'adaptive', budget_tokens: 8 }, { type: 'enabled', budget_tokens: 9 },
    { type: 'enabled', budget_tokens: 8, display: 'summarized' }]) {
    expectReason(classify(mainBody({ thinking })), 'variant-invalid');
  }
  for (const output_config of [undefined, {}, { effort: null }, { effort: 'high' }]) {
    expectReason(classify(mainBody({ output_config })), 'variant-invalid');
  }
  expectKind(classify(mainBody({
    thinking: { budget_tokens: 8, type: 'enabled' },
    output_config: { effort: policy.effort, format: { type: 'json_schema' } },
  })), 'tool-turn');
});

test('null variant fields require omission and a budgetless policy disallows a budget', () => {
  const noVariant = createCasePolicy({ ...policyInput, thinking: null, effort: null });
  expectKind(judgeRequest(noVariant, manifest, wire(mainBody({ thinking: undefined, output_config: undefined })),
    unissued), 'tool-turn');
  const body = mainBody({ thinking: undefined, output_config: { format: { type: 'json_schema' } } });
  expectKind(judgeRequest(noVariant, manifest, wire(body), unissued), 'tool-turn');
  for (const override of [{ thinking: null }, { thinking: policy.thinking }, { output_config: { effort: null } },
    { output_config: { effort: 'medium' } }]) {
    expectReason(judgeRequest(noVariant, manifest, wire({ ...body, ...override }), unissued), 'variant-invalid');
  }

  const adaptive = createCasePolicy({ ...policyInput, thinking: { type: 'adaptive' } });
  expectKind(judgeRequest(adaptive, manifest, wire(mainBody({ thinking: { type: 'adaptive' } })), unissued),
    'tool-turn');
  expectReason(judgeRequest(adaptive, manifest, wire(mainBody({ thinking: { type: 'adaptive', budget_tokens: 8 } })),
    unissued), 'variant-invalid');
});

test('title prompts support strings and text blocks with absent or empty tools', () => {
  expectKind(classify(mainBody({ system: titlePrompt, tools: undefined })), 'title');
  expectKind(classify(mainBody({ system: [{ type: 'text', text: titlePrompt }], tools: [] })), 'title');
  expectKind(classify(mainBody({ system: `Other prompt. ${titlePrompt}` })), 'tool-turn');
  expectKind(classify(mainBody({ system: [{ type: 'other', text: titlePrompt }] })), 'tool-turn');
});

test('title requests reject tools and either kind of tool history block', () => {
  for (const tools of [[{ name: policy.toolName }], null, {}]) {
    expectReason(classify(mainBody({ system: titlePrompt, tools })), 'title-tools');
  }
  const user = { role: 'user', content: [toolResult(toolUseId)] };
  for (const messages of [[assistant(toolUseId)], [user], [assistant(toolUseId), user]]) {
    expectReason(classify(mainBody({ system: titlePrompt, tools: [], messages }), issued), 'title-continuation');
  }
});

test('a main request requires exactly the one proposed tool name', () => {
  expectKind(classify(mainBody()), 'tool-turn');
  expectKind(classify(mainBody({ messages: [assistant(toolUseId)] })), 'tool-turn');
  for (const tools of [undefined, null, [], {}, [null], [{}], [{ name: 'other-tool' }],
    [{ name: policy.toolName }, { name: 'other-tool' }], [{ name: policy.toolName }, { name: policy.toolName }]]) {
    expectReason(classify(mainBody({ tools })), 'tools-invalid');
  }
});

test('a continuation matches the preceding assistant tool use and an issued ID without changing state', () => {
  const user = { role: 'user', content: [{ type: 'text', text: 'Result:' }, toolResult(toolUseId)] };
  const body = mainBody({ messages: [assistant(toolUseId), user] });
  const request = Object.freeze(wire(body));
  const bytesBefore = Buffer.from(request.bodyBytes);
  expectKind(judgeRequest(policy, manifest, request, issued), 'continuation');
  expectKind(judgeRequest(policy, manifest, request, issued), 'continuation');
  assert.deepEqual(issued.issuedToolUseIds, [toolUseId]);
  assert.deepEqual(request.bodyBytes, bytesBefore);
  expectReason(classify(body, unissued), 'continuation-invalid');
  expectReason(classify(mainBody({ messages: [assistant('toolu_other'), user] }), issued), 'continuation-invalid');
});

test('a continuation rejects misplaced, malformed and repeated results', () => {
  const use = assistant(toolUseId);
  const result = toolResult(toolUseId);
  const user = { role: 'user', content: [result] };
  const laterUser = { role: 'user', content: 'One more thing.' };
  for (const messages of [
    [user], [use, laterUser, user], [use, user, laterUser], [use, { ...user, role: 'assistant' }],
    [{ ...use, role: 'user' }, user], [use, { ...user, content: [toolResult(undefined)] }],
    [use, { ...user, content: [result, result] }], [use, user, use, user],
    [use, { ...user, content: [{ ...result, content: [result] }] }],
  ]) {
    expectReason(classify(mainBody({ messages }), issued), 'continuation-invalid');
  }
  expectReason(classify(mainBody({ system: [result] }), issued), 'continuation-invalid');
});
