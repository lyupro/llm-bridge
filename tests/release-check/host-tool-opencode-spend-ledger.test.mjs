import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  createManifest, ledgerReasons, openLedger, worstCaseCostMicros,
} from '../../scripts/release-check/host-tool-opencode-spend-ledger.mjs';
import { makeTempTree } from '../temp-tree.mjs';

const secret = Buffer.alloc(32, 0xab);
const bodyMarker = 'synthetic-private-body-marker';
const keyMarker = 'synthetic-private-api-key-marker';

function manifestInput(limits) {
  return {
    runId: 'ledger-test',
    destination: 'http://127.0.0.1:12345',
    models: {
      'test-main': { maxInputTokens: 10, maxOutputTokens: 100 },
      'test-title': { maxInputTokens: 5, maxOutputTokens: 100 },
    },
    prices: {
      'test-main': { inputMicrosPerMillion: 100_001, outputMicrosPerMillion: 300_001 },
      'test-title': { inputMicrosPerMillion: 100_001, outputMicrosPerMillion: 300_001 },
    },
    maxRequests: 5,
    maxCostMicros: 100,
    ...limits,
  };
}

function request(overrides) {
  return {
    attempt: 1,
    kind: 'main',
    method: 'POST',
    path: '/v1/messages',
    query: 'beta=true',
    bodyBytes: bodyBytes(),
    headers: {
      'content-type': 'application/json',
      'anthropic-version': 'test-version',
      'anthropic-beta': ['test-a', 'test-b'],
      'x-api-key': keyMarker,
    },
    ...overrides,
  };
}

function bodyBytes(model = 'test-main', maxTokens = 10) {
  return Buffer.from(JSON.stringify({ model, max_tokens: maxTokens, system: bodyMarker }), 'utf8');
}

function openFixture(limits) {
  const file = path.join(makeTempTree('spend-ledger-'), 'ledger.jsonl');
  const manifest = createManifest(manifestInput(limits));
  return { file, manifest, ledger: openLedger(file, manifest, { secret }) };
}

function reserve(ledger, wire = request()) {
  const result = ledger.reserve(wire);
  assert.equal(result.ok, true, result.reason);
  return result.permit;
}

function deny(actual, reason) {
  assert.deepEqual(actual, { ok: false, reason });
}

test('every ledger refusal uses the exported reason registry', () => {
  const file = new URL('../../scripts/release-check/host-tool-opencode-spend-ledger.mjs', import.meta.url);
  const source = readFileSync(file, 'utf8');
  const registry = source.match(/const reasonCodes = Object\.freeze\(\{([\s\S]+?)\}\);/u)[1];
  const codes = new Map([...registry.matchAll(/^  (\w+): '([a-z-]+)',/gmu)].map(([, key, code]) => [key, code]));
  const emitted = new Set();
  for (const [, argument] of source.matchAll(/\b(?:reject|errorFor)\(([^)]+)\)/gu)) {
    assert.match(argument, /^(?:reasonCodes\.\w+|opened\.reason|result\.reason|error\.code)$/u);
    if (argument.startsWith('reasonCodes.')) emitted.add(codes.get(argument.split('.')[1]));
  }
  assert.ok(Object.isFrozen(ledgerReasons));
  assert.deepEqual([...ledgerReasons].sort(), [...emitted].sort());
});

test('manifest digests are order-independent and cover every approved field', () => {
  const input = manifestInput();
  const manifest = createManifest(input);
  const reverseFields = (value) => Object.fromEntries(Object.entries(value).reverse());
  const reverseEntries = (table) => Object.fromEntries(Object.entries(table).reverse().map(
    ([id, entry]) => [id, reverseFields(entry)],
  ));
  const reordered = reverseFields({ ...input, models: reverseEntries(input.models), prices: reverseEntries(input.prices) });
  assert.match(manifest.digest, /^[0-9a-f]{64}$/u);
  assert.deepEqual(createManifest(reordered), manifest);
  for (const value of [manifest, manifest.models, manifest.prices, ...Object.values(manifest.models),
    ...Object.values(manifest.prices)]) {
    assert.ok(Object.isFrozen(value));
  }
  for (const change of [
    (draft) => { draft.runId += '-other'; },
    (draft) => { draft.destination = 'https://api.anthropic.com'; },
    (draft) => { draft.maxRequests += 1; },
    (draft) => { draft.maxCostMicros += 1; },
    (draft) => { draft.models['test-main'].maxInputTokens += 1; },
    (draft) => { draft.models['test-main'].maxOutputTokens += 1; },
    (draft) => { draft.prices['test-main'].inputMicrosPerMillion += 1; },
    (draft) => { draft.prices['test-main'].outputMicrosPerMillion += 1; },
    (draft) => {
      draft.models['another-model'] = draft.models['test-main'];
      draft.prices['another-model'] = draft.prices['test-main'];
    },
  ]) {
    const draft = manifestInput();
    change(draft);
    assert.notEqual(createManifest(draft).digest, manifest.digest);
  }
  input.models['test-main'].maxInputTokens = 999;
  assert.equal(manifest.models['test-main'].maxInputTokens, 10);
});

test('manifest requires exact fields, an allowed origin, complete price coverage and safe integers', () => {
  for (const value of [0, -1, 1.5, '2', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, undefined]) {
    assert.throws(() => createManifest(manifestInput({ maxRequests: value })), TypeError);
    assert.throws(() => createManifest(manifestInput({ maxCostMicros: value })), TypeError);
    const input = manifestInput();
    const entries = [input.models['test-main'], input.prices['test-title']];
    for (const entry of entries) {
      for (const field of Object.keys(entry)) {
        const original = entry[field];
        entry[field] = value;
        assert.throws(() => createManifest(input), TypeError);
        entry[field] = original;
      }
    }
  }
  for (const destination of ['http://localhost:12345', 'http://127.0.0.1:0', 'http://127.0.0.1:65536',
    'http://127.0.0.1:12345/v1', 'https://api.anthropic.com/', 'https://api.anthropic.com:443']) {
    assert.throws(() => createManifest(manifestInput({ destination })), TypeError);
  }
  assert.throws(() => createManifest(manifestInput({ extra: true })), TypeError);
  const { models, prices, ...fields } = manifestInput();
  assert.throws(() => createManifest({ ...fields, models }), TypeError);
  assert.throws(() => createManifest({ ...fields, models, prices: { 'test-main': prices['test-main'] } }), TypeError);
  assert.throws(() => createManifest({ ...fields, models, prices: { ...prices, extra: prices['test-main'] } }), TypeError);
  const extraBound = { ...models['test-main'], extra: 1 };
  assert.throws(() => createManifest({ ...fields, models: { ...models, 'test-main': extraBound }, prices }), TypeError);
});

test('worst-case cost rounds each side up and rejects an unknown model or excessive output', () => {
  const manifest = createManifest(manifestInput());
  assert.equal(worstCaseCostMicros(manifest, { model: 'test-main', maxTokens: 10 }), 6);
  assert.throws(() => worstCaseCostMicros(manifest, { model: 'test-main', maxTokens: 101 }),
    { code: 'tokens-over-bound' });
  assert.throws(() => worstCaseCostMicros(manifest, { model: 'toString', maxTokens: 10 }),
    { code: 'model-not-allowed' });
  const input = manifestInput();
  input.models['test-main'].maxInputTokens = 1_000_001;
  input.prices['test-main'].inputMicrosPerMillion = 10_000_000_001;
  assert.equal(worstCaseCostMicros(createManifest(input), { model: 'test-main', maxTokens: 1 }), 10_000_010_003);
});

test('a reservation survives reopening and a synced consume stays spent after reopening', () => {
  const { file, manifest, ledger } = openFixture();
  const wire = request();
  const permit = reserve(ledger, wire);
  const reopening = openLedger(file, manifest, { secret });
  const consume = { ...wire, permit, now: Date.now() };
  assert.deepEqual(reopening.consume(consume), { ok: true });
  deny(ledger.consume(consume), 'permit-replayed');
  deny(openLedger(file, manifest, { secret }).consume(consume), 'permit-replayed');
  assert.deepEqual(ledger.summary(), { requestsReserved: 1, requestsConsumed: 1, costReservedMicros: 6 });
  const raw = readFileSync(file, 'utf8');
  for (const marker of [bodyMarker, keyMarker, wire.headers['anthropic-version'],
    permit, permit.split('.')[1], secret.toString('hex')]) {
    assert.ok(!raw.includes(marker));
    assert.ok(!JSON.stringify(ledger.summary()).includes(marker));
  }
});

test('the permit binds exact bytes, method, path, query and listed headers', () => {
  const { ledger } = openFixture();
  const wire = request();
  const permit = reserve(ledger, wire);
  const consume = { ...wire, permit, now: Date.now() };
  const bytes = Buffer.from(wire.bodyBytes);
  bytes[bytes.indexOf(bodyMarker)] ^= 1;
  for (const change of [
    { bodyBytes: bytes },
    { method: 'PUT' },
    { path: '/v1/messages/' },
    { query: 'beta=false' },
    { headers: { ...wire.headers, 'anthropic-version': 'changed' } },
    { headers: { ...wire.headers, 'anthropic-beta': ['test-b', 'test-a'] } },
    { headers: { ...wire.headers, 'content-encoding': 'gzip' } },
  ]) {
    deny(ledger.consume({ ...consume, ...change }), 'request-mismatch');
  }
  assert.deepEqual(ledger.consume({
    ...consume,
    headers: {
      'X-API-KEY': 'different-key',
      'Anthropic-Beta': ['test-a', 'test-b'],
      'Anthropic-Version': 'test-version',
      'Content-Type': 'application/json',
    },
  }), { ok: true });
});

test('a tampered, unknown, expired or differently signed permit cannot be consumed', () => {
  const { file, manifest, ledger } = openFixture();
  const wire = request();
  const permit = reserve(ledger, wire);
  const consume = { ...wire, permit, now: Date.now() };
  const last = permit.endsWith('0') ? '1' : '0';
  deny(ledger.consume({ ...consume, permit: permit.slice(0, -1) + last }), 'permit-invalid');
  deny(ledger.consume({ ...consume, permit: '0'.repeat(32) + permit.slice(32) }), 'permit-unknown');
  const foreign = openLedger(file, manifest, { secret: Buffer.alloc(32, 0x12) });
  deny(ledger.consume({ ...consume, permit: reserve(foreign, wire) }), 'permit-invalid');
  const reservation = JSON.parse(readFileSync(file, 'utf8').split('\n')[1]);
  deny(ledger.consume({ ...consume, now: reservation.expiresAt }), 'permit-expired');
  assert.equal(ledger.summary().requestsConsumed, 0);
});

test('title and main attempts share each limit and an unused reservation stays charged', () => {
  const title = request({ kind: 'title', bodyBytes: bodyBytes('test-title') });
  const count = openFixture({ maxRequests: 1 }).ledger;
  reserve(count, title);
  deny(count.reserve(request()), 'count-exhausted');
  assert.deepEqual(count.summary(), { requestsReserved: 1, requestsConsumed: 0, costReservedMicros: 5 });

  const cost = openFixture({ maxCostMicros: 11 }).ledger;
  const unused = reserve(cost);
  deny(cost.consume({ ...request(), permit: unused, now: Date.now() + 60_000 }), 'permit-expired');
  reserve(cost, title);
  deny(cost.reserve(title), 'cost-exhausted');
  assert.deepEqual(cost.summary(), { requestsReserved: 2, requestsConsumed: 0, costReservedMicros: 11 });
});

test('a worst-case cost above the safe integer range cannot fit any approved budget', () => {
  const input = manifestInput({ maxCostMicros: Number.MAX_SAFE_INTEGER });
  input.models['test-main'].maxInputTokens = Number.MAX_SAFE_INTEGER;
  input.prices['test-main'].inputMicrosPerMillion = Number.MAX_SAFE_INTEGER;
  const { ledger, manifest } = openFixture(input);
  assert.throws(() => worstCaseCostMicros(manifest, { model: 'test-main', maxTokens: 10 }),
    { code: 'cost-exhausted' });
  deny(ledger.reserve(request()), 'cost-exhausted');
  assert.deepEqual(ledger.summary(), { requestsReserved: 0, requestsConsumed: 0, costReservedMicros: 0 });
});

test('an invalid request cannot reserve spend', () => {
  const { ledger } = openFixture();
  deny(ledger.reserve(null), 'body-invalid');
  deny(ledger.consume(null), 'permit-invalid');
  for (const body of [
    '{',
    '{"model":"test-main","max_tokens":0}',
    '{"model":"test-main"}',
    '{"model":"test-main","max_tokens":100,"max_tok\\u0065ns":1}',
    '{"max_tokens":10,"model":"unapproved","model":"test-main"}',
  ]) {
    deny(ledger.reserve(request({ bodyBytes: Buffer.from(body, 'utf8') })), 'body-invalid');
  }
  deny(ledger.reserve(request({ bodyBytes: bodyBytes('test-main', 101) })), 'tokens-over-bound');
  deny(ledger.reserve(request({ bodyBytes: bodyBytes('unapproved') })), 'model-not-allowed');
  assert.deepEqual(ledger.summary(), { requestsReserved: 0, requestsConsumed: 0, costReservedMicros: 0 });
});

test('a different manifest or invalid secret cannot open an existing ledger', () => {
  const { file, manifest } = openFixture();
  assert.throws(() => openLedger(file, createManifest(manifestInput({ maxRequests: 6 })), { secret }),
    { code: 'manifest-mismatch' });
  assert.throws(() => openLedger(file, { ...manifest, maxRequests: 6 }, { secret }),
    { code: 'manifest-mismatch' });
  assert.throws(() => openLedger(file, manifest, { secret: Buffer.alloc(31) }), TypeError);
});

test('malformed, incomplete and inconsistent records fail every later call closed', () => {
  for (const damage of ['not json\n', '{"type":"consumption"}\n', '{"type":"consumption"']) {
    const { file, manifest, ledger } = openFixture();
    const wire = request();
    const permit = reserve(ledger, wire);
    appendFileSync(file, damage, 'utf8');
    deny(ledger.reserve(wire), 'ledger-corrupt');
    deny(ledger.consume({ ...wire, permit, now: Date.now() }), 'ledger-corrupt');
    assert.throws(() => ledger.summary(), { code: 'ledger-corrupt' });
    assert.throws(() => openLedger(file, manifest, { secret }), { code: 'ledger-corrupt' });
  }
});

test('reserve and consume wait for a lock held briefly by another process', { timeout: 15_000 }, async (t) => {
  const { file, ledger } = openFixture();
  const wire = request();
  const helper = path.join(path.dirname(file), 'lock-holder.mjs');
  writeFileSync(helper, `
    import { unlinkSync, writeFileSync } from 'node:fs';
    const lock = process.argv[2];
    writeFileSync(lock, '', { encoding: 'utf8', flag: 'wx' });
    process.once('message', () => {
      setTimeout(() => {
        unlinkSync(lock);
        process.disconnect();
      }, 100);
    });
    process.send('locked');
  `, 'utf8');

  async function runWhileLocked(operation) {
    const child = fork(helper, [`${file}.lock`], {
      execArgv: [],
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    });
    const finished = once(child, 'exit');
    const [message] = await once(child, 'message');
    assert.equal(message, 'locked');
    child.send('release');
    const result = operation();
    assert.deepEqual(await finished, [0, null]);
    return result;
  }

  const reservation = await runWhileLocked(() => ledger.reserve(wire));
  assert.equal(reservation.ok, true, reservation.reason);
  assert.deepEqual(await runWhileLocked(() => ledger.consume({
    ...wire, permit: reservation.permit, now: Date.now(),
  })), { ok: true });
});

test('an outstanding lock blocks all operations without changing the ledger', () => {
  const { file, manifest, ledger } = openFixture();
  const wire = request();
  const permit = reserve(ledger, wire);
  const before = readFileSync(file, 'utf8');
  writeFileSync(`${file}.lock`, '', { encoding: 'utf8', flag: 'wx' });
  const start = performance.now();
  deny(ledger.reserve(wire), 'ledger-locked');
  const elapsed = performance.now() - start;
  assert.ok(elapsed >= 2000 && elapsed < 2250, `lock wait took ${elapsed} ms`);
  assert.equal(readFileSync(`${file}.lock`, 'utf8'), '');
  deny(ledger.consume({ ...wire, permit, now: Date.now() }), 'ledger-locked');
  assert.throws(() => ledger.summary(), { code: 'ledger-locked' });
  assert.throws(() => openLedger(file, manifest, { secret }), { code: 'ledger-locked' });
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('two processes racing the same permit produce one durable consume', { timeout: 15_000 }, async (t) => {
  const { file, manifest, ledger } = openFixture();
  const wire = request();
  const permit = reserve(ledger, wire);
  const moduleUrl = new URL('../../scripts/release-check/host-tool-opencode-spend-ledger.mjs', import.meta.url);
  const helper = path.join(path.dirname(file), 'consume-worker.mjs');
  writeFileSync(helper, `
    import { openLedger } from ${JSON.stringify(moduleUrl.href)};
    process.once('message', ({ file, manifest, secret, wire, permit }) => {
      const ledger = openLedger(file, manifest, { secret });
      process.once('message', (now) => {
        process.send(ledger.consume({ ...wire, permit, now }), () => process.disconnect());
      });
      process.send('ready');
    });
  `, 'utf8');
  const workers = [];
  t.after(() => {
    for (const child of workers) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  });
  for (let index = 0; index < 2; index += 1) {
    const child = fork(helper, {
      execArgv: [],
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      serialization: 'advanced',
    });
    workers.push(child);
    const ready = once(child, 'message');
    child.send({ file, manifest, secret, wire, permit });
    const [message] = await ready;
    assert.equal(message, 'ready');
  }
  const finished = workers.map((child) => once(child, 'exit'));
  const results = workers.map((child) => once(child, 'message'));
  const now = Date.now();
  for (const child of workers) child.send(now);
  const replies = (await Promise.all(results)).map(([reply]) => reply);
  assert.deepEqual(await Promise.all(finished), [[0, null], [0, null]]);
  assert.equal(replies.filter(({ ok }) => ok).length, 1);
  assert.match(replies.find(({ ok }) => !ok).reason, /^ledger-locked$|^permit-replayed$/u);
  deny(ledger.consume({ ...wire, permit, now }), 'permit-replayed');
  assert.equal(ledger.summary().requestsConsumed, 1);
});
