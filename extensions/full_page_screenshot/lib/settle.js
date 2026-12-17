// Waits for page size to stop changing before and after a full-page capture.
// Attaching the debugger shows an infobar that resizes the page, and a
// beyond-viewport capture can trigger lazy content that grows the page.
export const SETTLE = Object.freeze({
  minimumMs: 200,
  intervalMs: 50,
  maximumMs: 1000,
  maxRetries: 2,
});

const sameSize = (a, b) => a.cssWidth === b.cssWidth && a.cssHeight === b.cssHeight;
const realClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Waits minimumMs, then measures every intervalMs until two reads agree or
 * maximumMs has passed since the start. Returns the last measurement.
 * @template {{ cssWidth: number, cssHeight: number }} M
 * @param {() => Promise<M>} measure
 * @returns {Promise<{ metrics: M, stable: boolean }>}
 */
export async function settleLayout(measure, clock = realClock, timing = SETTLE) {
  const start = clock.now();
  await clock.sleep(timing.minimumMs);
  let previous = await measure();
  while (clock.now() - start < timing.maximumMs) {
    await clock.sleep(timing.intervalMs);
    const next = await measure();
    if (sameSize(previous, next)) {
      return { metrics: next, stable: true };
    }
    previous = next;
  }
  return { metrics: previous, stable: false };
}

/**
 * Settles, captures, and measures again. If the page size changed during the
 * capture, settles and captures again, at most maxRetries more times.
 * @template {{ cssWidth: number, cssHeight: number }} M
 * @template R
 * @param {() => Promise<M>} measure
 * @param {(metrics: M) => Promise<R>} capture
 * @returns {Promise<{ result: R, metrics: M, retries: number }>}
 */
export async function captureWhenStable(measure, capture, clock = realClock, timing = SETTLE) {
  for (let retries = 0; ; retries += 1) {
    const { metrics } = await settleLayout(measure, clock, timing);
    const result = await capture(metrics);
    if (retries >= timing.maxRetries || sameSize(metrics, await measure())) {
      return { result, metrics, retries };
    }
  }
}
