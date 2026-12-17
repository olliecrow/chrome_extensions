import assert from 'node:assert/strict';
import test from 'node:test';
import { SETTLE, captureWhenStable, settleLayout } from '../lib/settle.js';

function fakeClock() {
  const clock = { time: 0, sleeps: [] };
  clock.now = () => clock.time;
  clock.sleep = async (ms) => {
    clock.sleeps.push(ms);
    clock.time += ms;
  };
  return clock;
}

// Returns each height in turn, then keeps the last one.
function measurer(heights) {
  const reads = { count: 0 };
  reads.measure = async () => {
    const cssHeight = heights[Math.min(reads.count, heights.length - 1)];
    reads.count += 1;
    return { cssWidth: 1000, cssHeight };
  };
  return reads;
}

test('uses the documented timing', () => {
  assert.deepEqual(
    { ...SETTLE },
    { minimumMs: 200, intervalMs: 50, maximumMs: 1000, maxRetries: 2 }
  );
});

test('waits the minimum, then returns once two reads agree', async () => {
  const clock = fakeClock();
  const reads = measurer([500]);
  const { metrics, stable } = await settleLayout(reads.measure, clock);
  assert.equal(stable, true);
  assert.equal(metrics.cssHeight, 500);
  assert.deepEqual(clock.sleeps, [200, 50]);
  assert.equal(clock.time, 250);
});

test('keeps checking while the page grows', async () => {
  const clock = fakeClock();
  const reads = measurer([500, 800, 900, 900]);
  const { metrics, stable } = await settleLayout(reads.measure, clock);
  assert.equal(stable, true);
  assert.equal(metrics.cssHeight, 900);
  assert.equal(clock.time, 350);
});

test('gives up after the 1000 ms cap with the latest size', async () => {
  const clock = fakeClock();
  let height = 0;
  const measure = async () => {
    height += 100;
    return { cssWidth: 1000, cssHeight: height };
  };
  const { metrics, stable } = await settleLayout(measure, clock);
  assert.equal(stable, false);
  assert.equal(clock.time, 1000);
  assert.equal(metrics.cssHeight, height);
});

test('captures once when the size holds during the capture', async () => {
  const clock = fakeClock();
  const reads = measurer([700]);
  const captured = [];
  const { result, retries } = await captureWhenStable(
    reads.measure,
    async (metrics) => {
      captured.push(metrics.cssHeight);
      return 'png';
    },
    clock
  );
  assert.equal(result, 'png');
  assert.equal(retries, 0);
  assert.deepEqual(captured, [700]);
});

test('captures again when the page grows during the capture', async () => {
  const clock = fakeClock();
  let height = 700;
  const measure = async () => ({ cssWidth: 1000, cssHeight: height });
  const captured = [];
  const { result, retries } = await captureWhenStable(
    measure,
    async (metrics) => {
      captured.push(metrics.cssHeight);
      if (captured.length === 1) {
        height = 1400; // Lazy content loaded during the first capture.
      }
      return `png-${metrics.cssHeight}`;
    },
    clock
  );
  assert.equal(retries, 1);
  assert.equal(result, 'png-1400');
  assert.deepEqual(captured, [700, 1400]);
});

test('stops after two retries on a page that never stops growing', async () => {
  const clock = fakeClock();
  let height = 700;
  const measure = async () => ({ cssWidth: 1000, cssHeight: height });
  let captures = 0;
  const { retries } = await captureWhenStable(
    measure,
    async () => {
      captures += 1;
      height += 500;
      return 'png';
    },
    clock
  );
  assert.equal(retries, 2);
  assert.equal(captures, 3);
});
