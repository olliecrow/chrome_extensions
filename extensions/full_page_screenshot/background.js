import { planCapture } from './lib/capture-plan.js';
import { installDevReload } from './lib/dev-reload.js';
import { screenshotFilename } from './lib/filename.js';
import { restrictedReason } from './lib/restricted-url.js';
import { loadSettings } from './lib/settings.js';
import { captureWhenStable } from './lib/settle.js';
import { fitsViewport } from './lib/viewport-fit.js';

const CDP_VERSION = '1.3';
// The only DevTools protocol methods this extension may send. Never add
// Runtime.* or any method that reads or changes page content.
const ALLOWED_CDP_METHODS = Object.freeze(['Page.getLayoutMetrics', 'Page.captureScreenshot']);
const CDP_TIMEOUT_MS = 30_000;
const COPY_PAGE = 'copy.html';
// Chrome stops an idle service worker after 30 s, and a pending timer does not
// keep it alive. Every wait below that has no Chrome activity behind it ends
// sooner, so the job always reports a result.
const POPUP_OPEN_MS = 5_000; // For copy.html to open and connect.
const POPUP_COPY_MS = 25_000; // For copy.html to report back after it has the image.
// Chrome rejects extension messages over 64 MiB; larger captures download instead.
const MAX_POPUP_BASE64 = 56 * 1024 * 1024;
const DOWNLOAD_WAIT_MS = 25_000;
// For a script in the page, which a busy or frozen page may never run. An
// in-page clipboard write gets 1 s more per 10 MiB of base64: a 325 MB PNG
// took 33 s to copy in tests.
const IN_PAGE_MS = 15_000;
const IN_PAGE_MS_PER_BYTE = 1_000 / (10 * 1024 * 1024);
// For each step of the capture without the debugger. A page that takes longer
// gets the debugger capture instead, which waits longer.
const FITTING_PAGE_STEP_MS = 3_000;
const TOAST_MS = 2_500;
const TOAST_LONG_MS = 5_000; // For warnings and notices, which take longer to read.
const PAGE_CHANGED = 'The page changed during the capture, so the screenshot was discarded.';

const JOBS = {
  'copy-full': { scope: 'full', copy: true, download: false, done: 'Full page copied' },
  'copy-visible': { scope: 'visible', copy: true, download: false, done: 'Visible area copied' },
  'download-full': { scope: 'full', copy: false, download: true, done: 'Full page saved' },
  'both-full': { scope: 'full', copy: true, download: true, done: 'Full page copied and saved' },
};
const DEFAULT_ACTION_JOBS = { copy: 'copy-full', download: 'download-full', both: 'both-full' };
const MENU_ITEMS = [
  ['copy-full', 'Copy full page'],
  ['copy-visible', 'Copy visible area'],
  ['download-full', 'Download full page'],
];

const busyTabs = new Set();
// The capture waiting for copy.html to copy it, if any.
let pendingCopy = null;
// Goes up each time a copy job starts. Only the newest copy job may write to
// the clipboard, so a slow older capture never replaces a newer screenshot.
let clipboardGeneration = 0;
// Tracks tabs with a live on-page toast (tabId -> expiry ms) so fresh captures
// skip the removeToastInPage injection + 2x rAF roundtrip.
const toastedTabs = new Map();

const errorText = (error) => String(error?.message ?? error);

/** Settles with the promise, or rejects with signal.reason as soon as the signal aborts. */
function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

async function cdp(target, method, params, signal) {
  if (!ALLOWED_CDP_METHODS.includes(method)) {
    throw new Error(`Blocked DevTools method: ${method}`);
  }
  const timeout = AbortSignal.timeout(CDP_TIMEOUT_MS);
  try {
    return await abortable(
      chrome.debugger.sendCommand(target, method, params),
      AbortSignal.any([signal, timeout])
    );
  } catch (error) {
    throw timeout.aborted ? new Error(`The page did not respond to ${method}.`) : error;
  }
}

async function measure(target, signal) {
  const { cssContentSize, cssVisualViewport, visualViewport } = await cdp(
    target,
    'Page.getLayoutMetrics',
    undefined,
    signal
  );
  // visualViewport is in device pixels and cssVisualViewport in CSS pixels, so
  // their ratio is window.devicePixelRatio (screen scale factor * page zoom).
  return {
    cssWidth: cssContentSize.width,
    cssHeight: cssContentSize.height,
    devicePixelRatio: visualViewport.clientWidth / cssVisualViewport.clientWidth,
    zoom: cssVisualViewport.zoom || 1,
  };
}

async function captureFullPage(tabId, { resolution, forClipboard, signal }) {
  const target = { tabId };
  // Detaching (the user closes the debugger banner, or the tab goes away)
  // stops the capture at once instead of at the next command.
  const detached = new AbortController();
  const onDetach = (source, reason) => {
    if (source.tabId === tabId) {
      detached.abort(
        new Error(
          reason === 'canceled_by_user'
            ? 'Capture was canceled.'
            : 'The debugger was detached during the capture.'
        )
      );
    }
  };
  const stop = AbortSignal.any([signal, detached.signal]);
  const clock = {
    now: () => Date.now(),
    sleep: (ms) => abortable(new Promise((resolve) => setTimeout(resolve, ms)), stop),
  };
  chrome.debugger.onDetach.addListener(onDetach);
  try {
    // Not abortable: the detach in finally must run after the attach completes.
    await chrome.debugger.attach(target, CDP_VERSION);
    stop.throwIfAborted();
    const { result } = await captureWhenStable(
      () => measure(target, stop),
      async (metrics) => {
        const plan = planCapture({ ...metrics, resolution });
        const { data } = await cdp(
          target,
          'Page.captureScreenshot',
          {
            format: 'png',
            clip: plan.clip,
            captureBeyondViewport: true,
            // The clipboard decodes and re-encodes the image anyway.
            ...(forClipboard ? { optimizeForSpeed: true } : {}),
          },
          stop
        );
        return { base64: data, downscalePercent: plan.downscalePercent };
      },
      clock
    );
    return result;
  } finally {
    chrome.debugger.onDetach.removeListener(onDetach);
    await chrome.debugger.detach(target).catch(() => undefined);
  }
}

async function captureVisible(tab, signal) {
  for (let attempt = 0; ; attempt += 1) {
    signal.throwIfAborted();
    try {
      const dataUrl = await abortable(
        chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' }),
        signal
      );
      return { base64: dataUrl.slice(dataUrl.indexOf(',') + 1), downscalePercent: null };
    } catch (error) {
      if (attempt === 0 && /MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/i.test(errorText(error))) {
        await abortable(new Promise((resolve) => setTimeout(resolve, 550)), signal);
        continue;
      }
      throw error;
    }
  }
}

/** Resizes a PNG to exactly width x height. Returns it unchanged if it has that size already. */
async function resizePng(base64, width, height) {
  const bitmap = await createImageBitmap(
    new Blob([Uint8Array.fromBase64(base64)], { type: 'image/png' })
  );
  try {
    if (bitmap.width === width && bitmap.height === height) {
      return base64;
    }
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d');
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, width, height);
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    return new Uint8Array(await blob.arrayBuffer()).toBase64();
  } finally {
    bitmap.close();
  }
}

/**
 * Captures a page that fits inside the viewport without the debugger, so Chrome
 * shows no banner. Resolves with null when the page does not fit, the tab is not
 * the active one, or anything fails: the caller then uses captureFullPage().
 */
async function captureFittingPage(tab, resolution) {
  // Its own watch: a full-page job may go on after the tab stops being active,
  // but captureVisibleTab would then show another tab.
  const watch = watchTarget(tab, { stayActive: true });
  const measurePage = () =>
    inPage(tab.id, { timeoutMs: FITTING_PAGE_STEP_MS }, measureViewportInPage);
  try {
    await watch.verify();
    const before = await measurePage();
    if (!fitsViewport(before, resolution)) {
      return null;
    }
    await watch.verify();
    const shot = await captureVisible(
      tab,
      AbortSignal.any([watch.signal, AbortSignal.timeout(FITTING_PAGE_STEP_MS)])
    );
    // The page may have grown, scrolled, or been resized during the capture.
    const after = await measurePage();
    await watch.verify();
    const { viewportWidth, viewportHeight } = before;
    if (
      !fitsViewport(after, resolution) ||
      after.viewportWidth !== viewportWidth ||
      after.viewportHeight !== viewportHeight
    ) {
      return null;
    }
    if (resolution === 'css') {
      shot.base64 = await resizePng(shot.base64, viewportWidth, viewportHeight);
    }
    return shot;
  } catch {
    return null;
  } finally {
    watch.dispose();
  }
}

/**
 * Cancels the capture if the tab navigates, reloads, closes, or is replaced,
 * or (with stayActive) stops being the active tab or leaves its window.
 * Call it before the job's first await, so no change can come before it.
 */
function watchTarget(tab, { stayActive }) {
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error(PAGE_CHANGED));
  const onUpdated = (tabId, change) => {
    if (tabId === tab.id && (change.url !== undefined || change.status === 'loading')) {
      cancel();
    }
  };
  const onRemoved = (tabId) => tabId === tab.id && cancel();
  const onReplaced = (addedTabId, removedTabId) => removedTabId === tab.id && cancel();
  const onActivated = ({ tabId, windowId }) =>
    stayActive && windowId === tab.windowId && tabId !== tab.id && cancel();
  const onDetached = (tabId) => stayActive && tabId === tab.id && cancel();
  chrome.tabs.onUpdated.addListener(onUpdated);
  chrome.tabs.onRemoved.addListener(onRemoved);
  chrome.tabs.onReplaced.addListener(onReplaced);
  chrome.tabs.onActivated.addListener(onActivated);
  chrome.tabs.onDetached.addListener(onDetached);
  return {
    signal: controller.signal,
    /** Throws if the tab no longer shows the page the job started on. */
    async verify() {
      controller.signal.throwIfAborted();
      const current = await chrome.tabs.get(tab.id).catch(() => null);
      const moved = stayActive && (!current?.active || current.windowId !== tab.windowId);
      if (!current || current.url !== tab.url || moved) {
        cancel();
      }
      controller.signal.throwIfAborted();
    },
    dispose() {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      chrome.tabs.onReplaced.removeListener(onReplaced);
      chrome.tabs.onActivated.removeListener(onActivated);
      chrome.tabs.onDetached.removeListener(onDetached);
    },
  };
}

// The functions below run in the page's isolated world, so they must not use
// anything outside themselves. They keep the toast in a symbol-keyed property
// of the isolated world's globalThis: the page's scripts cannot reach it, and,
// unlike a named property, it never resolves to a page element by its id.

function measureViewportInPage() {
  const root = document.documentElement;
  const { body } = document;
  // The element whose client size is the viewport: <body> in quirks mode.
  const viewport = document.scrollingElement ?? root;
  return {
    contentWidth: Math.max(root.scrollWidth, body?.scrollWidth ?? 0),
    contentHeight: Math.max(root.scrollHeight, body?.scrollHeight ?? 0),
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    clientWidth: viewport.clientWidth,
    clientHeight: viewport.clientHeight,
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    pinchScale: window.visualViewport.scale,
    devicePixelRatio: window.devicePixelRatio,
  };
}

async function removeToastInPage() {
  const key = Symbol.for('fullPageScreenshot.toast');
  const host = globalThis[key];
  delete globalThis[key];
  if (!host?.isConnected) {
    return;
  }
  host.remove();
  // Two frames, so the page repaints without the toast before the capture.
  // The timer covers hidden tabs, where animation frames do not run.
  await new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
    setTimeout(resolve, 500);
  });
}

function showToastInPage(text, ms) {
  const key = Symbol.for('fullPageScreenshot.toast');
  globalThis[key]?.remove();
  const host = document.createElement('div');
  // Page rules such as "div { display: none }" or "direction: rtl" must not
  // reach the toast. Important inline styles beat every page rule, and "all"
  // leaves out direction and unicode-bidi.
  host.style.cssText =
    'all: initial !important; direction: ltr !important; unicode-bidi: normal !important;';
  // A closed shadow root keeps page styles and scripts away from the toast.
  const root = host.attachShadow({ mode: 'closed' });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    div { position: fixed; z-index: 2147483647; right: 16px; bottom: 16px; max-width: 360px;
      padding: 10px 14px; border-radius: 8px; background: #1f2937; color: #f9fafb;
      font: 500 14px/1.4 system-ui, sans-serif; box-shadow: 0 4px 16px rgb(0 0 0 / 30%);
      pointer-events: none;
      opacity: 0; transform: translateY(8px); transition: opacity 160ms, transform 160ms; }
    div.shown { opacity: 1; transform: none; }
    @media (prefers-reduced-motion: reduce) { div { transition: none; transform: none; } }
  `);
  root.adoptedStyleSheets = [sheet];
  const toast = document.createElement('div');
  toast.setAttribute('role', 'status');
  root.append(toast);
  document.documentElement.append(host);
  globalThis[key] = host;
  // Text added after the live region is in the page, so screen readers announce it.
  requestAnimationFrame(() => {
    toast.textContent = text;
    toast.classList.add('shown');
  });
  setTimeout(() => {
    toast.classList.remove('shown');
    setTimeout(() => {
      host.remove();
      if (globalThis[key] === host) {
        delete globalThis[key];
      }
    }, 200);
  }, ms);
}

async function writeClipboardInPage(base64, deadlineMs) {
  if (Date.now() >= deadlineMs) {
    return { ok: false, error: 'Timed out before writing' };
  }
  // Checking first avoids a console error on pages that block the clipboard.
  const policy = document.permissionsPolicy ?? document.featurePolicy;
  if (policy && !policy.allowsFeature('clipboard-write')) {
    return { ok: false, error: 'The page blocks clipboard writes' };
  }
  // Before decoding, so a page without the API does not decode the PNG for nothing.
  if (!navigator.clipboard?.write) {
    return { ok: false, error: 'Clipboard API is unavailable' };
  }
  try {
    const blob = new Blob([Uint8Array.fromBase64(base64)], { type: 'image/png' });
    if (Date.now() >= deadlineMs) {
      return { ok: false, error: 'Timed out before writing' };
    }
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/**
 * Runs func in the tab's isolated world. Resolves with its result, or with
 * undefined on failure or after timeoutMs.
 */
async function inPage(tabId, { timeoutMs = IN_PAGE_MS } = {}, func, ...args) {
  try {
    const [injection] = await abortable(
      chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', func, args }),
      AbortSignal.timeout(timeoutMs)
    );
    return injection?.result;
  } catch {
    return undefined; // No access to this page, or the page did not answer.
  }
}

async function copyInPage(tabId, base64) {
  const timeoutMs = IN_PAGE_MS + base64.length * IN_PAGE_MS_PER_BYTE;
  const deadlineMs = Date.now() + timeoutMs;
  return (
    (await inPage(tabId, { timeoutMs }, writeClipboardInPage, base64, deadlineMs))?.ok === true
  );
}

function isCopyPage(sender) {
  let url;
  try {
    url = new URL(sender.url);
  } catch {
    return false;
  }
  return (
    sender.id === chrome.runtime.id &&
    `${url.origin}${url.pathname}` === chrome.runtime.getURL(COPY_PAGE) &&
    !sender.tab
  );
}

// Opens copy.html as the action popup: an extension page that has focus can
// write to the clipboard when the page itself cannot (for example, because of
// a Permissions-Policy header). Resolves once the popup reports success.
function copyInPopup(tab, base64, notice) {
  if (base64.length > MAX_POPUP_BASE64) {
    return Promise.reject(new Error('The screenshot is too large to send to the copy window'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const job = {
      token: crypto.randomUUID(),
      base64,
      notice,
      port: null,
      timer: null,
      // Clears the popup so the next toolbar click runs a capture again.
      clearPopup() {
        if (pendingCopy === job) {
          pendingCopy = null;
          chrome.action.setPopup({ tabId: tab.id, popup: '' }).catch(() => undefined);
        }
      },
      // The one way this job ends. Safe to call more than once.
      finish(error) {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(job.timer);
        job.clearPopup();
        job.base64 = null;
        try {
          job.port?.disconnect();
        } catch {
          // Already disconnected.
        }
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      },
      // copy.html connected: it now has POPUP_COPY_MS to copy and report back.
      handOver(port) {
        job.port = port;
        clearTimeout(job.timer);
        job.timer = setTimeout(
          () => job.finish(new Error('Copy window did not answer')),
          POPUP_COPY_MS
        );
        job.clearPopup();
      },
    };
    job.timer = setTimeout(() => job.finish(new Error('Copy window did not open')), POPUP_OPEN_MS);
    pendingCopy?.finish(new Error('Replaced by a newer capture'));
    pendingCopy = job;
    chrome.action
      .setPopup({ tabId: tab.id, popup: `${COPY_PAGE}?job=${job.token}` })
      // A newer capture may have replaced this one while setPopup ran.
      .then(() => pendingCopy === job && chrome.action.openPopup({ windowId: tab.windowId }))
      .catch((error) => job.finish(error));
  });
}

chrome.runtime.onConnect.addListener((port) => {
  const job = pendingCopy;
  if (!job || !isCopyPage(port.sender)) {
    port.disconnect();
    return;
  }
  if (new URL(port.sender.url).searchParams.get('job') !== job.token) {
    port.disconnect(); // A popup left over from an older capture.
    return;
  }
  job.handOver(port);
  port.onMessage.addListener((message) =>
    job.finish(message?.ok === true ? null : new Error(message?.error || 'Copy failed'))
  );
  port.onDisconnect.addListener(() => job.finish(new Error('Copy window closed')));
  try {
    port.postMessage({ base64: job.base64, notice: job.notice });
  } catch (error) {
    job.finish(error);
  }
});

/**
 * Resolves with 'complete' once Chrome reports the download as finished, or
 * with 'pending' if it is still running after DOWNLOAD_WAIT_MS.
 */
function waitForDownload(id) {
  return new Promise((resolve, reject) => {
    const finish = (error, state) => {
      clearTimeout(timer);
      chrome.downloads.onChanged.removeListener(onChanged);
      return error ? reject(error) : resolve(state);
    };
    const check = (state, reason) => {
      if (state === 'complete') {
        finish(null, 'complete');
      } else if (state === 'interrupted') {
        finish(new Error(`The download failed (${reason || 'unknown reason'})`));
      }
    };
    const onChanged = (delta) => {
      if (delta.id === id && delta.state) {
        check(delta.state.current, delta.error?.current);
      }
    };
    // A very slow disk or a "save as" prompt: the download is still running, not failed.
    const timer = setTimeout(() => finish(null, 'pending'), DOWNLOAD_WAIT_MS);
    chrome.downloads.onChanged.addListener(onChanged);
    chrome.downloads
      .search({ id })
      .then(([item]) => item && check(item.state, item.error))
      .catch(() => undefined);
  });
}

/** Downloads shot.base64 and then releases it, so it is not kept while Chrome saves. */
async function downloadPng(shot, filename) {
  const started = chrome.downloads.download({
    url: `data:image/png;base64,${shot.base64}`,
    filename,
    conflictAction: 'uniquify',
    saveAs: false,
  });
  shot.base64 = null;
  return waitForDownload(await started);
}

const SUPERSEDED = 'superseded';

/**
 * Copies with the page, then the popup, while this job (generation) is still
 * the newest copy job. Returns 'page' or 'popup' for how it copied, SUPERSEDED
 * if a newer copy job owns the clipboard, or null if neither way worked.
 */
async function copy(tab, base64, notice, generation) {
  const superseded = () => generation !== clipboardGeneration;
  if (superseded()) {
    return SUPERSEDED;
  }
  if (await copyInPage(tab.id, base64)) {
    return 'page';
  }
  // The popup opens over the active tab of the window, so the tab must still be it.
  const current = await chrome.tabs.get(tab.id).catch(() => null);
  if (superseded()) {
    return SUPERSEDED;
  }
  if (!current?.active) {
    console.warn('Clipboard unavailable: the tab is no longer active');
    return null;
  }
  try {
    await copyInPopup(current, base64, notice);
    return 'popup';
  } catch (error) {
    if (superseded()) {
      return SUPERSEDED;
    }
    console.warn('Clipboard unavailable:', errorText(error));
    return null;
  }
}

const STILL_SAVING = 'Download started (still saving)';

/**
 * Delivers the image as the job asks. A capture is never lost: if the copy
 * fails, the image downloads instead. A download is reported as saved only
 * after Chrome reports it complete.
 * @returns {Promise<{ message: string, warning: boolean, pending: boolean, viaPopup: boolean }>}
 */
async function deliver(job, tab, shot, filename, notice, generation) {
  const copiedBy = job.copy ? await copy(tab, shot.base64, notice, generation) : null;
  if (job.copy && (!copiedBy || copiedBy === SUPERSEDED)) {
    const state = await downloadPng(shot, filename);
    const [reason, saved] =
      copiedBy === SUPERSEDED
        ? ['A newer screenshot took the clipboard', 'this one was saved to Downloads']
        : ['The clipboard was not available', 'the screenshot was downloaded instead'];
    return {
      message: `${reason}, so ${state === 'complete' ? saved : 'a download started instead (still saving)'}`,
      warning: true,
      pending: state !== 'complete',
      viaPopup: false,
    };
  }
  const viaPopup = copiedBy === 'popup';
  if (job.download) {
    let state;
    try {
      state = await downloadPng(shot, filename);
    } catch (error) {
      if (!job.copy) {
        throw error;
      }
      return {
        message: `Full page copied, but not saved: ${errorText(error)}`,
        warning: true,
        pending: false,
        viaPopup,
      };
    }
    if (state !== 'complete') {
      const message = job.copy ? `Full page copied. ${STILL_SAVING}` : STILL_SAVING;
      return { message, warning: false, pending: true, viaPopup };
    }
  }
  return { message: job.done, warning: false, pending: false, viaPopup };
}

async function setStatus(tabId, badge, title) {
  await Promise.all([
    chrome.action.setBadgeText({ tabId, text: badge }),
    chrome.action.setBadgeBackgroundColor({ tabId, color: badge === '!' ? '#b91c1c' : '#4b5563' }),
    chrome.action.setTitle({ tabId, title }),
  ]).catch(() => undefined); // The tab may have closed.
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

/**
 * Runs one capture job ('action' uses the default action from Options).
 * Resolves when the screenshot is delivered or the failure is shown on the badge.
 */
async function run(command, clickedTab) {
  const tab = clickedTab ?? (await activeTab());
  if (!tab?.id || busyTabs.has(tab.id)) {
    return;
  }
  busyTabs.add(tab.id);
  // Before any await, so a reload or window move during setup cancels the job.
  // The default action is never a visible-area capture.
  const watch = watchTarget(tab, { stayActive: JOBS[command]?.scope === 'visible' });
  const defaultTitle = chrome.runtime.getManifest().action.default_title;
  try {
    // Before the badge changes, so a page that cannot be captured never shows "…".
    const reason = restrictedReason(tab.url);
    if (reason) {
      throw new Error(reason);
    }
    const [, settings] = await Promise.all([setStatus(tab.id, '…', 'Capturing…'), loadSettings()]);
    const job = JOBS[command === 'action' ? DEFAULT_ACTION_JOBS[settings.defaultAction] : command];
    if (!job) {
      throw new Error(`Unknown command: ${command}`);
    }
    let generation = null;
    if (job.copy) {
      generation = ++clipboardGeneration;
      // An older copy still waiting in the popup must not write after this one.
      pendingCopy?.finish(new Error('Replaced by a newer capture'));
    }
    let shot;
    try {
      await watch.verify();
      if (Date.now() < (toastedTabs.get(tab.id) ?? 0)) {
        toastedTabs.delete(tab.id);
        await inPage(tab.id, {}, removeToastInPage);
        await watch.verify();
      }
      if (job.scope === 'visible') {
        shot = await captureVisible(tab, watch.signal);
      } else {
        shot = await captureFittingPage(tab, settings.resolution);
        if (!shot) {
          await watch.verify(); // Never show the debugger banner for a canceled job.
          shot = await captureFullPage(tab.id, {
            resolution: settings.resolution,
            forClipboard: job.copy && !job.download,
            signal: watch.signal,
          });
        }
      }
      await watch.verify();
    } finally {
      watch.dispose();
    }
    const filename = screenshotFilename({ title: tab.title, url: tab.url });
    const notice = shot.downscalePercent
      ? `Scaled to ${shot.downscalePercent}% to stay under the 120-megapixel limit.`
      : '';
    const outcome = await deliver(job, tab, shot, filename, notice, generation);
    shot = null; // Release the image before the feedback.
    const summary = [`${outcome.message}.`, notice].filter(Boolean).join(' ');
    const explain = outcome.warning || outcome.pending;
    // The popup shows its own message for a copy-only job.
    if (settings.showToast && !(outcome.viaPopup && !job.download)) {
      const ms = explain || notice ? TOAST_LONG_MS : TOAST_MS;
      toastedTabs.set(tab.id, Date.now() + ms + 500);
      await inPage(tab.id, {}, showToastInPage, summary, ms);
    }
    await setStatus(tab.id, '', explain ? summary : notice || defaultTitle);
  } catch (error) {
    await setStatus(tab.id, '!', errorText(error));
  } finally {
    watch.dispose();
    busyTabs.delete(tab.id);
  }
}

chrome.action.onClicked.addListener((tab) => run('action', tab));
chrome.commands.onCommand.addListener((command, tab) => run(command, tab));
chrome.contextMenus.onClicked.addListener((info, tab) => run(info.menuItemId, tab));
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    for (const [id, title] of MENU_ITEMS) {
      chrome.contextMenus.create({ id, title, contexts: ['action'] });
    }
  });
});

installDevReload({ isBusy: () => busyTabs.size > 0 || pendingCopy !== null });

// Lets the E2E tests start a job without a real click (see test/e2e/).
globalThis.fullPageScreenshot = { run };
