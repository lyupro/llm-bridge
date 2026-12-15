/** Owns the loopback observer for a single review attempt. */
import { startLoopbackObserver } from './loopback-observer.mjs';
import { routeThroughObserver } from './review-loopback-route.mjs';

const DEFAULT_MAX_OBSERVATIONS = 256;

export async function withReviewObserver({
  upstream, args, run, startObserver = startLoopbackObserver, maxObservations = DEFAULT_MAX_OBSERVATIONS,
}) {
  if (!Number.isSafeInteger(maxObservations) || maxObservations < 0) {
    throw new RangeError('maxObservations must be a nonnegative safe integer');
  }
  const state = {
    runResult: undefined, observations: [], observationsLost: false, observerCloseFailed: false,
  };
  let observer;
  try {
    observer = await startObserver({
      upstreamBase: upstream,
      onObservation(observation) {
        if (state.observations.length < maxObservations) state.observations.push(observation);
        else state.observationsLost = true;
      },
    });
  } catch {
    // D50 keeps upstream details out of pre-start diagnostics.
    const code = 'EREVIEW_OBSERVER_START';
    throw Object.assign(new Error(code), { code });
  }

  try {
    try {
      state.runResult = await run(routeThroughObserver({ args, upstream, port: observer.port }));
    } finally {
      // D50 collects evidence after shutdown so callbacks during close still count.
      try {
        await observer.close();
      } catch {
        state.observerCloseFailed = true;
      }
    }
  } catch (error) {
    try {
      Object.defineProperty(error, 'observerState', { value: state, configurable: true });
    } catch {
      // D50 still needs settled evidence for failures that cannot carry properties.
      throw Object.assign(new Error('Review attempt failed', { cause: error }), { observerState: state });
    }
    throw error;
  }
  return state;
}
