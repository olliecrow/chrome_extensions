import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_OUTPUT_PIXELS, planCapture } from '../lib/capture-plan.js';

test('keeps every device pixel by default', () => {
  const plan = planCapture({
    cssWidth: 1280,
    cssHeight: 4000,
    devicePixelRatio: 2,
    resolution: 'device',
  });
  assert.deepEqual(plan.clip, { x: 0, y: 0, width: 1280, height: 4000, scale: 1 });
  assert.equal(plan.outputWidth, 2560);
  assert.equal(plan.outputHeight, 8000);
  assert.equal(plan.downscalePercent, null);
});

test('1x resolution renders one image pixel per CSS pixel', () => {
  const plan = planCapture({
    cssWidth: 1280,
    cssHeight: 4000,
    devicePixelRatio: 2,
    resolution: 'css',
  });
  assert.equal(plan.clip.scale, 0.5);
  assert.equal(plan.outputWidth, 1280);
  assert.equal(plan.outputHeight, 4000);
  assert.equal(plan.downscalePercent, null);
});

test('rounds fractional page sizes up and handles fractional ratios', () => {
  const plan = planCapture({
    cssWidth: 1000.4,
    cssHeight: 2000.1,
    devicePixelRatio: 1.5,
    resolution: 'device',
  });
  assert.equal(plan.clip.width, 1001);
  assert.equal(plan.clip.height, 2001);
  assert.equal(plan.clip.scale, 1);
  assert.equal(plan.outputWidth, 1502);
});

test('page zoom enlarges the clip, which Chrome measures in zoomed pixels', () => {
  // A 2x screen at 150% zoom: devicePixelRatio 3.
  const metrics = { cssWidth: 1000, cssHeight: 2000, devicePixelRatio: 3, zoom: 1.5 };
  const device = planCapture({ ...metrics, resolution: 'device' });
  assert.deepEqual(device.clip, { x: 0, y: 0, width: 1500, height: 3000, scale: 1 });
  assert.equal(device.outputWidth, 3000);
  assert.equal(device.outputHeight, 6000);
  const oneX = planCapture({ ...metrics, resolution: 'css' });
  assert.equal(oneX.clip.width, 1500);
  assert.equal(oneX.clip.scale, 1 / 3);
  assert.equal(oneX.outputWidth, 1000);
});

test('falls back to ratio 1 for missing or invalid ratios', () => {
  for (const devicePixelRatio of [undefined, 0, -1, Number.NaN, Infinity]) {
    const plan = planCapture({
      cssWidth: 10,
      cssHeight: 10,
      devicePixelRatio,
      zoom: devicePixelRatio,
    });
    assert.equal(plan.clip.scale, 1);
    assert.equal(plan.outputWidth, 10);
  }
});

test('downscales pages over 120 megapixels and reports the percentage', () => {
  assert.equal(MAX_OUTPUT_PIXELS, 120e6);
  const plan = planCapture({
    cssWidth: 1500,
    cssHeight: 120_000,
    devicePixelRatio: 1,
    resolution: 'device',
  });
  assert.ok(plan.outputWidth * plan.outputHeight <= MAX_OUTPUT_PIXELS);
  assert.ok(plan.outputWidth * plan.outputHeight > 0.999 * MAX_OUTPUT_PIXELS);
  assert.equal(plan.downscalePercent, 81);
  assert.ok(plan.clip.scale < 1);
});

test('the pixel budget applies to device pixels on high-DPI screens', () => {
  const plan = planCapture({
    cssWidth: 1500,
    cssHeight: 30_000,
    devicePixelRatio: 2,
    resolution: 'device',
  });
  // 3000 x 60000 = 180 Mpx before scaling.
  assert.ok(plan.outputWidth * plan.outputHeight <= MAX_OUTPUT_PIXELS);
  assert.equal(plan.downscalePercent, 81);
  // The same page at 1x is 45 Mpx and needs no scaling.
  const oneX = planCapture({
    cssWidth: 1500,
    cssHeight: 30_000,
    devicePixelRatio: 2,
    resolution: 'css',
  });
  assert.equal(oneX.downscalePercent, null);
});

test('stays under the budget whichever way each side rounds', () => {
  for (const [cssWidth, cssHeight] of [
    [1201, 99_999],
    [7777, 33_333],
    [32_000, 4_000],
    [1, 500_000_000],
  ]) {
    const plan = planCapture({ cssWidth, cssHeight, devicePixelRatio: 1.25 });
    const scale = plan.clip.scale * 1.25;
    const worst = Math.ceil(cssWidth * scale) * Math.ceil(cssHeight * scale);
    assert.ok(worst <= MAX_OUTPUT_PIXELS, `${cssWidth}x${cssHeight}: ${worst}`);
  }
});
