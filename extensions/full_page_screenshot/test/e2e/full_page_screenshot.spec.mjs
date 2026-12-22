import fs from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { launchExtension } from '../../../../tools/ext-harness.mjs';
import { planCapture } from '../../lib/capture-plan.js';
import { pngHeader, samplePng } from './png.mjs';

const ORIGIN = 'https://example.com';
// A toolbar click grants activeTab. Tests start jobs from the service worker
// without a click, so they pre-grant all hosts instead (captureVisibleTab
// accepts only activeTab or <all_urls>).
const GRANT = ['<all_urls>'];
const CORNERS = {
  'top-left': [
    [10, 10],
    [255, 0, 0],
  ],
  'top-right': [
    [-10, 10],
    [0, 160, 0],
  ],
  'bottom-left': [
    [10, -10],
    [0, 0, 255],
  ],
  'bottom-right': [
    [-10, -10],
    [255, 0, 255],
  ],
};

// A white page of an exact size with a colored square in each corner. If a
// capture repeated the viewport, a bottom corner would show the wrong color.
function markerPage(width, height) {
  const square = (side, rgb) =>
    `<div style="position:absolute;${side};width:120px;height:120px;background:rgb(${rgb})"></div>`;
  return {
    contentType: 'text/html; charset=utf-8',
    body: `<!doctype html><html><head><meta charset="utf-8"><title>Marker page ${width}x${height}</title>
<style>html,body{margin:0;padding:0;background:#fff}</style></head>
<body><div style="position:relative;width:${width}px;height:${height}px">
${square('left:0;top:0', CORNERS['top-left'][1])}
${square('right:0;top:0', CORNERS['top-right'][1])}
${square('left:0;bottom:0', CORNERS['bottom-left'][1])}
${square('right:0;bottom:0', CORNERS['bottom-right'][1])}
</div></body></html>`,
  };
}

const RED = [255, 0, 0];
const redPage = (width, height) => ({
  contentType: 'text/html; charset=utf-8',
  body: `<!doctype html><html><head><title>Red</title>
<style>html,body{margin:0;background:rgb(255,0,0)}</style></head>
<body><div style="width:${width}px;height:${height}px"></div></body></html>`,
});

const READER = { contentType: 'text/html', body: '<!doctype html><title>Reader</title>' };

let ext;

test.afterEach(async () => {
  await ext?.close();
  ext = undefined;
});

async function launch(fixtures, options = {}) {
  ext = await launchExtension('full_page_screenshot', {
    fixtures: { [`${ORIGIN}/reader`]: READER, ...fixtures },
    grantHosts: GRANT,
    clipboard: true,
    ...options,
  });
  return ext;
}

const run = (command) =>
  ext.sw.evaluate((name) => globalThis.fullPageScreenshot.run(name), command);

const badgeText = () =>
  ext.sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return chrome.action.getBadgeText({ tabId: tab.id });
  });

// Uses the clipboard from a separate page, so the page under test keeps its state.
async function withReader(callback) {
  const reader = await ext.context.newPage();
  try {
    await reader.goto(`${ORIGIN}/reader`);
    return await reader.evaluate(callback);
  } finally {
    await reader.close();
  }
}

const clearClipboard = () => withReader(() => navigator.clipboard.writeText('not a screenshot'));

async function readClipboardPng() {
  const base64 = await withReader(async () => {
    const items = await navigator.clipboard.read();
    const item = items.find((entry) => entry.types.includes('image/png'));
    if (!item) {
      return null;
    }
    return new Uint8Array(await (await item.getType('image/png')).arrayBuffer()).toBase64();
  });
  expect(base64, 'clipboard holds a PNG').toBeTruthy();
  return Buffer.from(base64, 'base64');
}

// Records the filenames the extension asks for. The harness renames files on
// disk, so chrome.downloads.search cannot show them.
const recordDownloadNames = () =>
  ext.sw.evaluate(() => {
    globalThis.downloadNames = [];
    const download = chrome.downloads.download.bind(chrome.downloads);
    chrome.downloads.download = (options) => {
      globalThis.downloadNames.push(options.filename);
      return download(options);
    };
  });

// Counts chrome.debugger.attach calls in globalThis.attachCalls. With
// navigateTo, each attach then sends the tab to that address.
const spyOnAttach = (navigateTo = null) =>
  ext.sw.evaluate((url) => {
    globalThis.attachCalls = 0;
    const attach = chrome.debugger.attach.bind(chrome.debugger);
    chrome.debugger.attach = async (target, version) => {
      globalThis.attachCalls += 1;
      await attach(target, version);
      if (url) {
        await chrome.tabs.update(target.tabId, { url });
      }
    };
  }, navigateTo);

// Records the text of every toast and every tooltip the extension sets.
const spyOnFeedback = () =>
  ext.sw.evaluate(() => {
    globalThis.toasts = [];
    globalThis.titles = [];
    const executeScript = chrome.scripting.executeScript.bind(chrome.scripting);
    chrome.scripting.executeScript = (injection) => {
      if (injection.func.name === 'showToastInPage') {
        globalThis.toasts.push(injection.args[0]);
      }
      return executeScript(injection);
    };
    const setTitle = chrome.action.setTitle.bind(chrome.action);
    chrome.action.setTitle = (details) => {
      globalThis.titles.push(details.title);
      return setTitle(details);
    };
  });

const swGlobal = (name) => ext.sw.evaluate((key) => globalThis[key], name);

const actionTitle = () =>
  ext.sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return chrome.action.getTitle({ tabId: tab.id });
  });

// Samples a grid of points across the whole image.
async function samplesGrid(png, step) {
  const { width, height } = pngHeader(png);
  const points = [];
  for (let y = step / 2; y < height; y += step) {
    for (let x = step / 2; x < width; x += step) {
      points.push([Math.floor(x), Math.floor(y)]);
    }
  }
  return (await samplePng(png, points)).pixels;
}

// The toast sits 16 px from the bottom-right corner of the viewport.
const TOAST_COLOR = [31, 41, 55];
async function toastShown(page) {
  const { pixels } = await samplePng(await page.screenshot(), [[-40, -30]]);
  return pixels[0].slice(0, 3).every((value, index) => Math.abs(value - TOAST_COLOR[index]) <= 3);
}

function expectColor(actual, expected, label) {
  expect(actual, label).toHaveLength(4);
  actual.slice(0, 3).forEach((value, index) => {
    expect(Math.abs(value - expected[index]), `${label}: ${actual}`).toBeLessThanOrEqual(3);
  });
}

async function expectCorners(png, scale = 1) {
  const names = Object.keys(CORNERS);
  const points = names.map((name) => CORNERS[name][0].map((v) => Math.round(v * scale)));
  const { pixels } = await samplePng(png, points);
  names.forEach((name, index) => expectColor(pixels[index], CORNERS[name][1], name));
}

test('copies the whole page without changing the scroll position', async () => {
  await launch({ [`${ORIGIN}/tall`]: markerPage(3000, 5000) });
  const page = ext.context.pages()[0];
  await page.goto(`${ORIGIN}/tall`);
  await clearClipboard();
  await page.evaluate(() => window.scrollTo(700, 1500));

  await run('copy-full');

  const png = await readClipboardPng();
  expect(pngHeader(png)).toMatchObject({ width: 3000, height: 5000 });
  await expectCorners(png);
  expect(await page.evaluate(() => [window.scrollX, window.scrollY])).toEqual([700, 1500]);
  expect(await badgeText()).toBe('');
  ext.assertClean();
});

test('downloads the whole page as a PNG file', async () => {
  await launch({ [`${ORIGIN}/tall`]: markerPage(3000, 5000) });
  const page = ext.context.pages()[0];
  await page.goto(`${ORIGIN}/tall`);
  await recordDownloadNames();

  await run('download-full');

  const download = await ext.waitForDownload();
  const png = await fs.readFile(download.path);
  expect(pngHeader(png)).toMatchObject({ width: 3000, height: 5000 });
  await expectCorners(png);
  expect(await ext.sw.evaluate(() => globalThis.downloadNames)).toEqual([
    expect.stringMatching(/^Marker page 3000x5000 \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d\.png$/),
  ]);
  ext.assertClean();
});

// markerPage(800, 600) in the 1280x720 viewport: the image is the viewport, and
// the colored squares sit at the corners of the 800x600 box, not of the image.
async function expectShortPage(png, scale = 1) {
  expect(pngHeader(png)).toMatchObject({ width: 1280 * scale, height: 720 * scale });
  const names = Object.keys(CORNERS);
  const inBox = ([x, y]) => [x < 0 ? 800 + x : x, y < 0 ? 600 + y : y];
  const boxPoints = names.map((name) => inBox(CORNERS[name][0]));
  // Just inside and outside the inner edges of two squares, and the empty page.
  const edges = [
    [[118, 60], CORNERS['top-left'][1], 'inside the top-left square'],
    [[122, 60], [255, 255, 255], 'right of the top-left square'],
    [[798, 598], CORNERS['bottom-right'][1], 'inside the bottom-right square'],
    [[802, 598], [255, 255, 255], 'right of the bottom-right square'],
    [[1270, 710], [255, 255, 255], 'the empty bottom-right of the viewport'],
  ];
  const points = [...boxPoints, ...edges.map(([point]) => point)];
  const { pixels } = await samplePng(
    png,
    points.map((point) => point.map((v) => v * scale))
  );
  names.forEach((name, index) => expectColor(pixels[index], CORNERS[name][1], name));
  edges.forEach(([, rgb, label], index) => expectColor(pixels[names.length + index], rgb, label));
}

test('a page that fits the viewport copies and downloads without the debugger', async () => {
  await launch({ [`${ORIGIN}/short`]: markerPage(800, 600) });
  const page = ext.context.pages()[0];
  await page.goto(`${ORIGIN}/short`);
  await clearClipboard();
  await spyOnAttach();

  await run('copy-full');
  await expectShortPage(await readClipboardPng());

  // The first toast is still showing here and must not be in the image.
  await run('download-full');
  await expectShortPage(await fs.readFile((await ext.waitForDownload()).path));

  await clearClipboard();
  // Chrome allows two captureVisibleTab calls per second; a third would fall
  // back to the debugger.
  await page.waitForTimeout(1_100);
  await run('both-full');
  await expectShortPage(await readClipboardPng());
  await expectShortPage(await fs.readFile((await ext.waitForDownload()).path));

  expect(await swGlobal('attachCalls'), 'the debugger never attaches').toBe(0);
  expect(await badgeText()).toBe('');
  ext.assertClean();
});

test('the 1x option scales a page that fits on a 2x screen, without the debugger', async () => {
  await launch(
    { [`${ORIGIN}/short`]: markerPage(800, 600) },
    { args: ['--force-device-scale-factor=2'] }
  );
  const page = ext.context.pages()[0];
  // Playwright's viewport emulation reports a ratio of 1; show the page the real one.
  const session = await ext.context.newCDPSession(page);
  await session.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 720,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await page.goto(`${ORIGIN}/short`);
  expect(await page.evaluate(() => window.devicePixelRatio)).toBe(2);
  await spyOnAttach();

  await run('download-full');
  await expectShortPage(await fs.readFile((await ext.waitForDownload()).path), 2);

  await ext.sw.evaluate(() => chrome.storage.sync.set({ resolution: 'css' }));
  await run('download-full');
  await expectShortPage(await fs.readFile((await ext.waitForDownload()).path));

  expect(await swGlobal('attachCalls'), 'the debugger never attaches').toBe(0);
  ext.assertClean();
});

test('a page that fits falls back to the debugger in a background tab', async () => {
  await launch({
    [`${ORIGIN}/short`]: markerPage(800, 600),
    [`${ORIGIN}/red`]: redPage(800, 600),
  });
  const page = ext.context.pages()[0];
  await page.goto(`${ORIGIN}/short`);
  const front = await ext.context.newPage();
  await front.goto(`${ORIGIN}/red`);
  await front.bringToFront();
  await spyOnAttach();

  await ext.sw.evaluate(async (url) => {
    const tab = (await chrome.tabs.query({})).find((entry) => entry.url === url);
    await globalThis.fullPageScreenshot.run('download-full', tab);
  }, `${ORIGIN}/short`);

  // The image shows the job's own tab, not the red tab in front.
  await expectShortPage(await fs.readFile((await ext.waitForDownload()).path));
  expect(await swGlobal('attachCalls')).toBe(1);
  ext.assertClean();
});

test('a page that grows during the quick capture is captured again in full', async () => {
  await launch({ [`${ORIGIN}/short`]: markerPage(800, 600) });
  const page = ext.context.pages()[0];
  await page.goto(`${ORIGIN}/short`);
  await spyOnAttach();
  await ext.sw.evaluate(() => {
    const capture = chrome.tabs.captureVisibleTab.bind(chrome.tabs);
    chrome.tabs.captureVisibleTab = async (windowId, options) => {
      const image = await capture(windowId, options);
      const [tab] = await chrome.tabs.query({ active: true, windowId });
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          document.body.firstElementChild.style.height = '2000px';
        },
      });
      return image;
    };
  });

  await run('download-full');

  const png = await fs.readFile((await ext.waitForDownload()).path);
  expect(pngHeader(png)).toMatchObject({ width: 1280, height: 2000 });
  expect(await swGlobal('attachCalls')).toBe(1);
  ext.assertClean();
});

test('copies only the visible area', async () => {
  await launch({ [`${ORIGIN}/tall`]: markerPage(3000, 5000) });
  const page = ext.context.pages()[0];
  await page.goto(`${ORIGIN}/tall`);
  await clearClipboard();
  const viewport = await page.evaluate(() => ({
    width: Math.round(window.innerWidth * window.devicePixelRatio),
    height: Math.round(window.innerHeight * window.devicePixelRatio),
  }));
  await spyOnAttach();

  await run('copy-visible');

  const png = await readClipboardPng();
  expect(pngHeader(png)).toMatchObject(viewport);
  const { pixels } = await samplePng(png, [[10, 10]]);
  expectColor(pixels[0], CORNERS['top-left'][1], 'top-left');
  expect(await swGlobal('attachCalls'), 'copy-visible never attaches the debugger').toBe(0);
  ext.assertClean();
});

test('copies through the popup when the page blocks clipboard writes', async () => {
  const blocked = {
    ...markerPage(1500, 1500),
    headers: { 'Permissions-Policy': 'clipboard-write=()' },
  };
  await launch({ [`${ORIGIN}/no-clipboard`]: blocked });
  const page = ext.context.pages()[0];
  await clearClipboard();
  await page.goto(`${ORIGIN}/no-clipboard`);
  const pageCanWrite = await page.evaluate(() =>
    document.featurePolicy.allowsFeature('clipboard-write')
  );
  expect(pageCanWrite, 'fixture blocks clipboard writes').toBe(false);

  await run('copy-full');

  const png = await readClipboardPng();
  expect(pngHeader(png)).toMatchObject({ width: 1500, height: 1500 });
  await expectCorners(png);
  const popup = await ext.sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return chrome.action.getPopup({ tabId: tab.id });
  });
  expect(popup, 'copy popup is cleared after use').toBe('');
  expect(await ext.sw.evaluate(() => chrome.downloads.search({})), 'no fallback download').toEqual(
    []
  );
  ext.assertClean();
});

test('refuses browser pages without attaching the debugger', async () => {
  await launch({});
  const page = ext.context.pages()[0];
  await page.goto('chrome://version');
  await spyOnAttach();

  await run('copy-full');

  expect(await badgeText()).toBe('!');
  // Without host access, Chrome hides the address of chrome:// pages.
  expect(await actionTitle()).toMatch(/^This page cannot be captured\. Chrome does not allow/);
  expect(await swGlobal('attachCalls')).toBe(0);
  ext.assertClean();
});

test('downscales a page over 120 megapixels and keeps its bottom', async () => {
  test.setTimeout(90_000);
  // Wider than the 1280 px viewport, so the page width is exactly this.
  const width = 1500;
  const height = 120_000;
  await launch({ [`${ORIGIN}/huge`]: markerPage(width, height) });
  const page = ext.context.pages()[0];
  await page.goto(`${ORIGIN}/huge`);

  await run('download-full');

  const png = await fs.readFile((await ext.waitForDownload({ timeout: 60_000 })).path);
  const { width: outWidth, height: outHeight } = pngHeader(png);
  const plan = planCapture({ cssWidth: width, cssHeight: height, devicePixelRatio: 1 });
  const scale = plan.clip.scale;
  expect(outWidth * outHeight).toBeLessThanOrEqual(120e6);
  expect(Math.abs(outWidth - plan.outputWidth)).toBeLessThanOrEqual(1);
  expect(Math.abs(outHeight - plan.outputHeight)).toBeLessThanOrEqual(1);
  await expectCorners(png, scale);
  expect(await actionTitle()).toMatch(/Scaled to 81%/);
  ext.assertClean();
});

test('options persist in storage.sync and change the toolbar action', async () => {
  await launch({ [`${ORIGIN}/tall`]: markerPage(1500, 900) });
  const options = await ext.context.newPage();
  await options.goto(ext.url('options.html'));
  await expect(options.locator('input[name="defaultAction"][value="copy"]')).toBeChecked();
  await expect(options.locator('input[name="resolution"][value="device"]')).toBeChecked();
  await expect(options.locator('input[name="showToast"]')).toBeChecked();

  await options.locator('input[name="defaultAction"][value="download"]').check();
  await options.locator('input[name="showToast"]').uncheck();
  await expect(options.locator('#saved')).toHaveText('Saved.');
  await options.reload();
  await expect(options.locator('input[name="defaultAction"][value="download"]')).toBeChecked();
  await expect(options.locator('input[name="showToast"]')).not.toBeChecked();
  expect(await ext.sw.evaluate(() => chrome.storage.sync.get(null))).toEqual({
    defaultAction: 'download',
    showToast: false,
  });
  const shortcut = await options.evaluate(
    async () =>
      (await chrome.commands.getAll()).find((command) => command.name === '_execute_action')
        .shortcut
  );
  expect(shortcut, 'the default action has a shortcut').toBeTruthy();
  await expect(options.locator('#shortcuts')).toContainText(shortcut);
  await options.close();

  const page = ext.context.pages()[0];
  await page.goto(`${ORIGIN}/tall`);
  await run('action');
  const png = await fs.readFile((await ext.waitForDownload()).path);
  expect(pngHeader(png)).toMatchObject({ width: 1500, height: 900 });
  ext.assertClean();
});

test('page zoom counts as device pixels; the 1x option halves a 200% capture', async () => {
  await launch({ [`${ORIGIN}/tall`]: markerPage(1500, 2000) });
  const page = ext.context.pages()[0];
  await page.goto(`${ORIGIN}/tall`);
  await ext.sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    await chrome.tabs.setZoom(tab.id, 2);
  });
  await expect.poll(() => page.evaluate(() => window.devicePixelRatio)).toBe(2);

  await run('download-full');
  const device = await fs.readFile((await ext.waitForDownload()).path);
  expect(pngHeader(device)).toMatchObject({ width: 3000, height: 4000 });
  await expectCorners(device, 2);

  await ext.sw.evaluate(() => chrome.storage.sync.set({ resolution: 'css' }));
  await run('download-full');
  const oneX = await fs.readFile((await ext.waitForDownload()).path);
  expect(pngHeader(oneX)).toMatchObject({ width: 1500, height: 2000 });
  await expectCorners(oneX);
  ext.assertClean();
});

test('a screen scale that differs from page zoom gives the right size', async () => {
  // A real screen scale: CDP device-metrics emulation does not change what
  // Page.captureScreenshot renders. Playwright's viewport emulation hides the
  // screen scale from the page, so the page reports page zoom only.
  await launch(
    { [`${ORIGIN}/tall`]: markerPage(1500, 2000) },
    { args: ['--force-device-scale-factor=2'] }
  );
  const page = ext.context.pages()[0];
  await page.goto(`${ORIGIN}/tall`);
  await ext.sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    await chrome.tabs.setZoom(tab.id, 1.5);
  });
  await expect.poll(() => page.evaluate(() => window.devicePixelRatio)).toBe(1.5);

  await run('download-full');
  const device = await fs.readFile((await ext.waitForDownload()).path);
  expect(pngHeader(device)).toMatchObject({ width: 4500, height: 6000 });
  await expectCorners(device, 3);

  await ext.sw.evaluate(() => chrome.storage.sync.set({ resolution: 'css' }));
  await run('download-full');
  const oneX = await fs.readFile((await ext.waitForDownload()).path);
  expect(pngHeader(oneX)).toMatchObject({ width: 1500, height: 2000 });
  await expectCorners(oneX);
  ext.assertClean();
});

test('a capture right after a copy does not include the toast', async () => {
  await launch({ [`${ORIGIN}/red`]: redPage(1500, 900) });
  const page = ext.context.pages()[0];
  await page.goto(`${ORIGIN}/red`);

  await run('copy-full');
  await expect.poll(() => toastShown(page), 'the copy shows a toast').toBe(true);
  await run('download-full');

  const png = await fs.readFile((await ext.waitForDownload()).path);
  expect(pngHeader(png)).toMatchObject({ width: 1500, height: 900 });
  const pixels = await samplesGrid(png, 16);
  const notRed = pixels.filter((rgba) => rgba.slice(0, 3).some((v, i) => Math.abs(v - RED[i]) > 3));
  expect(notRed, 'every sampled pixel is red').toEqual([]);
  ext.assertClean();
});

test("the page's own element with the toast's id stays, and page styles cannot hide the toast", async () => {
  // A page element with the id the toast once used, and rules that would hide
  // or flip a plain div. The page fits the viewport: a full-page capture of a
  // right-to-left page that scrolls sideways leaves the viewport shorter.
  const page_ = {
    contentType: 'text/html; charset=utf-8',
    body: `<!doctype html><html dir="rtl"><head><title>Own toast</title>
<style>html,body{margin:0;background:rgb(255,0,0)} div{display:none!important}</style></head>
<body><div id="fullPageScreenshotToast">page content</div>
<p style="width:800px;height:600px;margin:0"></p></body></html>`,
  };
  await launch({ [`${ORIGIN}/own-toast`]: page_ });
  const page = ext.context.pages()[0];
  await page.goto(`${ORIGIN}/own-toast`);
  const ownElement = () =>
    page.evaluate(() => document.getElementById('fullPageScreenshotToast')?.textContent);

  await run('download-full');
  await ext.waitForDownload();
  expect(await ownElement(), 'the first capture keeps the page element').toBe('page content');
  await expect.poll(() => toastShown(page), 'the toast shows despite page styles').toBe(true);

  await run('download-full');
  await ext.waitForDownload();
  expect(await ownElement(), 'a later capture keeps the page element').toBe('page content');
  expect(await badgeText()).toBe('');
  ext.assertClean();
});

test('copy and download together, with and without the toast', async () => {
  await launch({ [`${ORIGIN}/red`]: redPage(1500, 900) });
  const page = ext.context.pages()[0];
  await page.goto(`${ORIGIN}/red`);
  await clearClipboard();
  await ext.sw.evaluate(() => chrome.storage.sync.set({ defaultAction: 'both' }));
  await spyOnFeedback();

  await run('action');

  expect(pngHeader(await readClipboardPng())).toMatchObject({ width: 1500, height: 900 });
  const saved = await fs.readFile((await ext.waitForDownload()).path);
  expect(pngHeader(saved)).toMatchObject({ width: 1500, height: 900 });
  expect(await swGlobal('toasts')).toEqual(['Full page copied and saved.']);
  await expect.poll(() => toastShown(page)).toBe(true);
  expect(await badgeText()).toBe('');

  await ext.sw.evaluate(() => chrome.storage.sync.set({ showToast: false }));
  await run('download-full');
  await ext.waitForDownload();
  expect(await swGlobal('toasts'), 'no new toast').toHaveLength(1);
  expect(await toastShown(page), 'the old toast is gone').toBe(false);
  ext.assertClean();
});

test('a download alone shows a toast with the scale notice', async () => {
  test.setTimeout(90_000);
  await launch({ [`${ORIGIN}/huge`]: redPage(1500, 120_000) });
  const page = ext.context.pages()[0];
  await page.goto(`${ORIGIN}/huge`);
  await spyOnFeedback();

  await run('download-full');

  await ext.waitForDownload({ timeout: 60_000 });
  expect(await swGlobal('toasts')).toEqual([
    'Full page saved. Scaled to 81% to stay under the 120-megapixel limit.',
  ]);
  ext.assertClean();
});

test('navigating during a capture discards the image', async () => {
  await launch({
    [`${ORIGIN}/tall`]: markerPage(1500, 2000),
    [`${ORIGIN}/other`]: redPage(800, 600),
  });
  const page = ext.context.pages()[0];
  await page.goto(`${ORIGIN}/tall`);
  await spyOnFeedback();
  await spyOnAttach(`${ORIGIN}/other`);

  await run('download-full');

  expect(await swGlobal('attachCalls')).toBe(1);
  expect((await swGlobal('titles')).at(-1)).toMatch(/page changed during the capture/);
  expect(await ext.sw.evaluate(() => chrome.downloads.search({})), 'nothing saved').toEqual([]);
  // Playwright stays attached too, so ask Chrome whether this extension is.
  const stillAttached = await ext.sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return chrome.debugger.detach({ tabId: tab.id }).then(
      () => true,
      () => false
    );
  });
  expect(stillAttached, 'the extension detached the debugger').toBe(false);
  await expect(page).toHaveURL(`${ORIGIN}/other`);
  ext.assertClean();
});

test('downloads instead when neither the page nor the popup can copy', async () => {
  const blocked = {
    ...markerPage(1500, 1500),
    headers: { 'Permissions-Policy': 'clipboard-write=()' },
  };
  await launch({ [`${ORIGIN}/no-clipboard`]: blocked });
  const page = ext.context.pages()[0];
  await page.goto(`${ORIGIN}/no-clipboard`);
  await ext.sw.evaluate(() => {
    chrome.action.openPopup = () => Promise.reject(new Error('Popup blocked by the test'));
  });

  await run('copy-full');

  const png = await fs.readFile((await ext.waitForDownload()).path);
  expect(pngHeader(png)).toMatchObject({ width: 1500, height: 1500 });
  await expectCorners(png);
  expect(await actionTitle()).toMatch(/clipboard was not available/);
  expect(await badgeText()).toBe('');
  const popup = await ext.sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return chrome.action.getPopup({ tabId: tab.id });
  });
  expect(popup, 'copy popup is cleared after a failure').toBe('');
  ext.assertClean();
});

test('a newer copy keeps the clipboard; an older, slower copy downloads instead', async () => {
  await launch({
    [`${ORIGIN}/older`]: markerPage(3000, 5000),
    [`${ORIGIN}/newer`]: markerPage(1280, 3000),
  });
  const older = ext.context.pages()[0];
  await older.goto(`${ORIGIN}/older`);
  const newer = await ext.context.newPage();
  await newer.goto(`${ORIGIN}/newer`);
  await clearClipboard();
  await newer.bringToFront();
  await spyOnFeedback();

  // The older capture starts first, then waits at attach until the newer copy
  // has finished, so it is always the slower of the two.
  await ext.sw.evaluate(async (origin) => {
    const tabs = await chrome.tabs.query({});
    const tabAt = (path) => tabs.find((tab) => tab.url === `${origin}${path}`);
    const olderTab = tabAt('/older');
    let release;
    const newerDone = new Promise((resolve) => {
      release = resolve;
    });
    const attach = chrome.debugger.attach.bind(chrome.debugger);
    chrome.debugger.attach = async (target, version) => {
      if (target.tabId === olderTab.id) {
        await newerDone;
      }
      return attach(target, version);
    };
    const olderJob = globalThis.fullPageScreenshot.run('copy-full', olderTab);
    await globalThis.fullPageScreenshot.run('copy-full', tabAt('/newer'));
    release();
    await olderJob;
  }, ORIGIN);

  const clipboard = await readClipboardPng();
  expect(pngHeader(clipboard), 'the newer image wins the clipboard').toMatchObject({
    width: 1280,
    height: 3000,
  });
  await expectCorners(clipboard);
  const saved = await fs.readFile((await ext.waitForDownload()).path);
  expect(pngHeader(saved), 'the older image is downloaded').toMatchObject({
    width: 3000,
    height: 5000,
  });
  await expectCorners(saved);
  expect(await swGlobal('titles')).toContain(
    'A newer screenshot took the clipboard, so this one was saved to Downloads.'
  );
  ext.assertClean();
});
