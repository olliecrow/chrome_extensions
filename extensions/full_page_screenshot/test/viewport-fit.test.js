import assert from 'node:assert/strict';
import test from 'node:test';
import { fitsViewport } from '../lib/viewport-fit.js';

const SHORT_PAGE = Object.freeze({
  contentWidth: 1280,
  contentHeight: 600,
  viewportWidth: 1280,
  viewportHeight: 720,
  clientWidth: 1280,
  clientHeight: 720,
  scrollX: 0,
  scrollY: 0,
  pinchScale: 1,
  devicePixelRatio: 1,
});
const fits = (changes, resolution = 'device') =>
  fitsViewport({ ...SHORT_PAGE, ...changes }, resolution);

test('a page no larger than the viewport fits', () => {
  assert.equal(fits({}), true);
  assert.equal(fits({ contentHeight: 720 }), true, 'exactly the viewport size');
});

test('a page larger than the viewport on either axis does not fit', () => {
  assert.equal(fits({ contentWidth: 1281 }), false);
  assert.equal(fits({ contentHeight: 721 }), false);
});

test('a scrolled page does not fit, in either direction', () => {
  assert.equal(fits({ scrollX: 1 }), false);
  assert.equal(fits({ scrollX: -1 }), false, 'right-to-left pages scroll to negative values');
  assert.equal(fits({ scrollY: 0.5 }), false);
});

test('a visible scrollbar does not fit; a 1 px rounding difference does', () => {
  assert.equal(fits({ contentWidth: 1265, clientWidth: 1265 }), false);
  assert.equal(fits({ clientHeight: 705 }), false);
  assert.equal(fits({ clientWidth: 1279, clientHeight: 719 }), true);
});

test('a pinch-zoomed page does not fit, because only part of it is visible', () => {
  assert.equal(fits({ pinchScale: 1.5 }), false);
});

test('1x resolution needs at least one screen pixel per CSS pixel', () => {
  assert.equal(fits({ devicePixelRatio: 2 }, 'css'), true);
  assert.equal(fits({ devicePixelRatio: 1 }, 'css'), true);
  assert.equal(fits({ devicePixelRatio: 0.5 }, 'css'), false);
  assert.equal(fits({ devicePixelRatio: 0.5 }, 'device'), true);
});

test('a failed or incomplete measurement does not fit', () => {
  assert.equal(fitsViewport(undefined, 'device'), false);
  assert.equal(fitsViewport(null, 'device'), false);
  assert.equal(fitsViewport({}, 'device'), false);
});
