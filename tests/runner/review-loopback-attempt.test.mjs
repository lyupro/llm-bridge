import assert from 'node:assert/strict';
import http from 'node:http';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import { withReviewObserver } from '../../src/home/lib/runner/review-loopback-attempt.mjs';

const upstream = 'https://review.example.test/backend-api';
const args = Object.freeze(['exec', '-']);
const baseUrlPrefix = 'model_providers.llmbridge.base_url=';

function requestUpgrade(url) {
  return new Promise((resolve, reject) => {
    // The real observer refuses upgrades locally, so this never contacts the upstream.
    const request = http.get(url, { headers: { connection: 'Upgrade', upgrade: 'websocket' } }, (response) => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
      response.on('error', reject);
    });
    request.on('error', reject);
    request.setTimeout(5000, () => request.destroy(new Error('Observer did not answer')));
  });
}

test('parallel attempts route copies through distinct real observers and return only their own observations', async () => {
  const ports = new Map();
  const paths = ['/first', '/second'];
  const results = await Promise.all(paths.map((path) => withReviewObserver({
    upstream,
    args,
    async run(routedArgs) {
      assert.notEqual(routedArgs, args);
      assert.equal(routedArgs[0], 'exec');
      assert.equal(routedArgs.at(-1), '-');
      assert.ok(routedArgs.includes('model_provider=llmbridge'));
      const base = routedArgs.find((arg) => arg.startsWith(baseUrlPrefix));
      assert.match(base, /^model_providers\.llmbridge\.base_url=http:\/\/127\.0\.0\.1:[1-9]\d*$/);
      const url = new URL(path, base.slice(baseUrlPrefix.length));
      assert.equal(ports.has(path), false);
      ports.set(path, url.port);
      assert.equal(await requestUpgrade(url), 501);
      return path;
    },
  })));

  assert.deepEqual(args, ['exec', '-']);
  assert.notEqual(ports.get(paths[0]), ports.get(paths[1]));
  assert.notEqual(results[0].observations, results[1].observations);
  for (const [index, path] of paths.entries()) {
    const result = results[index];
    assert.deepEqual(Object.keys(result).sort(), ['observations', 'observationsLost', 'observerCloseFailed', 'runResult']);
    assert.equal(result.runResult, path);
    assert.equal(result.observationsLost, false);
    assert.equal(result.observerCloseFailed, false);
    assert.deepEqual(result.observations.map((observation) => observation.seq), [1, 1]);
    assert.equal(result.observations[0].path, path);
    assert.equal(result.observations[1].reason, 'websocket-refused');
    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes('base_url'));
    assert.ok(!serialized.includes(`127.0.0.1:${ports.get(path)}`));
    assert.ok(!serialized.includes(upstream));
  }
});

test('D50 waits for close before exposing observations, including callbacks during shutdown', async () => {
  let observe;
  const result = await withReviewObserver({
    upstream,
    args,
    async startObserver({ upstreamBase, onObservation }) {
      assert.equal(upstreamBase, upstream);
      observe = onObservation;
      return {
        port: 43210,
        async close() {
          await nextTurn();
          observe({ phase: 'response' });
        },
      };
    },
    run() {
      observe({ phase: 'request' });
      return 'finished';
    },
  });
  assert.deepEqual(result, {
    runResult: 'finished',
    observations: [{ phase: 'request' }, { phase: 'response' }],
    observationsLost: false,
    observerCloseFailed: false,
  });
});

test('keeps only the bounded prefix and flags overflow during close', async () => {
  let observe;
  const result = await withReviewObserver({
    upstream,
    args,
    maxObservations: 2,
    startObserver({ onObservation }) {
      observe = onObservation;
      return { port: 43210, close: () => observe({ seq: 3 }) };
    },
    run() {
      observe({ seq: 1 });
      observe({ seq: 2 });
    },
  });
  assert.deepEqual(result.observations, [{ seq: 1 }, { seq: 2 }]);
  assert.equal(result.observationsLost, true);
});

test('rejects invalid observation bounds before opening an observer', async () => {
  for (const maxObservations of [-1, 1.5, Infinity, NaN, '2']) {
    await assert.rejects(withReviewObserver({
      upstream,
      args,
      maxObservations,
      startObserver: () => assert.fail('Observer started for an invalid bound'),
      run: () => assert.fail('Run called for an invalid bound'),
    }), RangeError);
  }
});

test('observer start rejection has a fixed diagnostic and leaves run uncalled', async () => {
  const run = test.mock.fn();
  await assert.rejects(withReviewObserver({
    upstream,
    args,
    async startObserver() { throw new Error(upstream); },
    run,
  }), (error) => {
    assert.equal(error.code, 'EREVIEW_OBSERVER_START');
    assert.equal(error.message, error.code);
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.equal(run.mock.callCount(), 0);
});

test('route refusal preserves the route code and closes the observer without calling run', async () => {
  const run = test.mock.fn();
  const close = test.mock.fn();
  await assert.rejects(withReviewObserver({
    upstream,
    args: ['exec', '-c', 'model_provider=openai', '-'],
    startObserver: () => ({ port: 43210, close }),
    run,
  }), { code: 'EREVIEW_OBSERVER_OVERRIDE' });
  assert.equal(run.mock.callCount(), 0);
  assert.equal(close.mock.callCount(), 1);
});

for (const closeFails of [false, true]) {
  test(`rethrows the original run error with settled evidence when close ${closeFails ? 'fails' : 'succeeds'}`, async () => {
    const failure = new Error('Review failed');
    await assert.rejects(withReviewObserver({
      upstream,
      args,
      startObserver({ onObservation }) {
        return {
          port: 43210,
          async close() {
            await nextTurn();
            onObservation({ phase: 'response' });
            if (closeFails) throw new Error('Close failed');
          },
        };
      },
      async run() { throw failure; },
    }), (error) => {
      assert.equal(error, failure);
      assert.deepEqual(error.observerState, {
        runResult: undefined,
        observations: [{ phase: 'response' }],
        observationsLost: false,
        observerCloseFailed: closeFails,
      });
      return true;
    });
  });
}

test('preserves a frozen run error as the cause when evidence cannot be attached to it', async () => {
  const failure = Object.freeze(new Error('Frozen review failure'));
  await assert.rejects(withReviewObserver({
    upstream,
    args,
    startObserver: () => ({ port: 43210, close() {} }),
    run() { throw failure; },
  }), (error) => {
    assert.equal(error.cause, failure);
    assert.equal(error.observerState.observerCloseFailed, false);
    return true;
  });
});

test('keeps a successful run result and records a close rejection', async () => {
  const runResult = { exitCode: 0 };
  const result = await withReviewObserver({
    upstream,
    args,
    startObserver: () => ({
      port: 43210,
      async close() { throw new Error('Close failed'); },
    }),
    run: () => runResult,
  });
  assert.equal(result.runResult, runResult);
  assert.equal(result.observerCloseFailed, true);
});
