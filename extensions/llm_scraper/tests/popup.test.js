import { readFileSync } from 'node:fs';
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { installBackground } from '../src/background/controller.js';
import { initPopup } from '../src/popup/popup.js';
import { createChromeMock } from './chrome-mock.js';

const POPUP_HTML = readFileSync(new URL('../src/popup/popup.html', import.meta.url), 'utf8');

const MINIMAL_POPUP_HTML = `
  <input type="checkbox" id="crawlMode">
  <input type="number" id="maxPages" value="50">
  <input type="number" id="concurrency" value="3">
  <input type="number" id="delay" value="0">
  <button id="startButton">Start</button>
  <button id="stopButton" disabled>Stop</button>
  <button id="clearLogButton">Clear Log</button>
  <div id="status" aria-live="polite">Ready</div>
  <span id="processed">0</span>
  <span id="total">0</span>
  <div id="debugLog"></div>
`;

function sendMessageResponse(chromeApi, response) {
  chromeApi.runtime.sendMessage.mock.mockImplementation((message, callback) => {
    const payload = message?.action === 'status' ? { success: true, running: false } : response;
    if (typeof callback === 'function') {
      callback(payload);
      return undefined;
    }
    return Promise.resolve(payload);
  });
}

async function flushPopupClick() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function loadPopup(chromeApi, html = POPUP_HTML) {
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`, {
    url: 'https://example.com/',
  });
  initPopup(dom.window.document, chromeApi);
  return flushPopupClick().then(() => dom);
}

describe('popup controls', () => {
  let chromeApi;

  beforeEach(() => {
    chromeApi = createChromeMock();
  });

  test('single-page Start skips permissions and preserves a completion before the reply', async () => {
    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;
    const port = chromeApi.runtime.connect.mock.calls.at(-1).result;
    const notify = port.onMessage.addListener.mock.calls[0].arguments[0];
    chromeApi.runtime.sendMessage.mock.mockImplementation((message, callback) => {
      assert.equal(message.action, 'start');
      notify({
        status: 'Saved errors.example.md',
        tone: 'success',
        processed: 1,
        total: 1,
        done: true,
        hasMarkdown: true,
      });
      callback({ success: true });
    });
    document.getElementById('startButton').click();
    assert.equal(chromeApi.permissions.request.mock.callCount(), 0);
    assert.equal(document.getElementById('startButton').disabled, false);
    assert.equal(document.getElementById('copyButton').disabled, false);
    assert.equal(document.getElementById('processed').textContent, '1');
    assert.ok(document.getElementById('status').classList.contains('status-success'));
  });

  test('does not switch to running state when start fails', async () => {
    sendMessageResponse(chromeApi, { success: false, error: 'A task already exists for this tab' });
    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;

    document.getElementById('startButton').click();
    await flushPopupClick();

    assert.equal(document.getElementById('startButton').disabled, false);
    assert.equal(document.getElementById('stopButton').disabled, true);
    assert.ok(
      document
        .getElementById('status')
        .textContent.includes('Error starting task: A task already exists for this tab')
    );
    assert.ok(document.getElementById('status').classList.contains('status-error'));
    assert.ok(
      document
        .getElementById('debugLog')
        .textContent.includes('Error starting task: A task already exists for this tab')
    );
  });

  for (const closes of [true, false]) {
    test(`a grant starts one crawl when the popup ${closes ? 'closes' : 'stays open'}`, async () => {
      const { taskManager } = installBackground(chromeApi);
      const receive = chromeApi.runtime.onMessage.addListener.mock.calls[0].arguments[0];
      const grant = chromeApi.permissions.onAdded.addListener.mock.calls[0].arguments[0];
      chromeApi.runtime.sendMessage.mock.mockImplementation((message, callback) => {
        receive(message, { id: chromeApi.runtime.id }, callback);
      });
      let armed;
      let finishPermission;
      chromeApi.permissions.request.mock.mockImplementation((_permissions, callback) => {
        armed = chromeApi.runtime.sendMessage.mock.calls.at(-1).arguments[0];
        finishPermission = callback;
      });
      const dom = await loadPopup(chromeApi);
      const { document } = dom.window;
      document.getElementById('crawlMode').checked = true;
      document.getElementById('maxDepth').value = '4';
      document.getElementById('startButton').click();
      assert.equal(armed.action, 'arm-crawl');
      assert.equal(armed.tabId, 1);
      assert.equal(armed.url, 'https://example.com');
      assert.equal(armed.settings.maxDepth, 4);
      assert.deepEqual(
        armed.origins,
        chromeApi.permissions.request.mock.calls[0].arguments[0].origins
      );
      assert.equal(taskManager.getTask(1), null);
      if (closes) {
        dom.window.close();
      }
      grant({ origins: armed.origins });
      await flushPopupClick();
      assert.equal(taskManager.getSummary(1).processed, 1);
      if (!closes) {
        // Even a callback delivered after completion must not start a second download.
        finishPermission(true);
        assert.equal(document.getElementById('startButton').disabled, false);
        assert.equal(document.getElementById('processed').textContent, '1');
      }
      const starts = chromeApi.runtime.sendMessage.mock.calls.filter(
        (call) => call.arguments[0].action === 'start'
      );
      assert.equal(starts.length, closes ? 0 : 1);
      assert.equal(chromeApi.downloads.download.mock.callCount(), 1);
    });
  }

  test('switches to running state and forwards maxDepth when start succeeds', async () => {
    sendMessageResponse(chromeApi, { success: true });
    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;

    document.getElementById('crawlMode').checked = true;
    document.getElementById('maxDepth').value = '4';
    document.getElementById('startButton').click();
    await flushPopupClick();

    assert.equal(document.getElementById('startButton').disabled, true);
    assert.equal(document.getElementById('stopButton').disabled, false);
    const request = chromeApi.permissions.request.mock.calls[0].arguments;
    assert.deepEqual(request[0], {
      origins: [
        'http://example.com/*',
        'https://example.com/*',
        'http://www.example.com/*',
        'https://www.example.com/*',
      ],
    });
    assert.equal(typeof request[1], 'function');

    const startCall = chromeApi.runtime.sendMessage.mock.calls.find(
      (call) => call.arguments[0]?.action === 'start'
    );
    assert.equal(startCall.arguments[0].settings.maxDepth, 4);
    assert.equal(startCall.arguments[0].settings.crawlMode, true);
  });

  test('locks Start immediately against double-click during permission and start roundtrip', async () => {
    let finishPermission;
    let finishStart;
    chromeApi.permissions.request.mock.mockImplementation((_permissions, callback) => {
      finishPermission = () => callback(true);
    });
    chromeApi.runtime.sendMessage.mock.mockImplementation((message, callback) => {
      if (message?.action === 'status') {
        callback({ success: true, running: false });
        return undefined;
      }
      if (message?.action === 'start') {
        finishStart = () => callback({ success: false, error: 'Start rejected' });
        return undefined;
      }
      callback({ success: true });
      return undefined;
    });

    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;
    document.getElementById('crawlMode').checked = true;
    const startButton = document.getElementById('startButton');

    startButton.click();
    assert.equal(startButton.disabled, true);
    startButton.dispatchEvent(new dom.window.MouseEvent('click'));
    assert.equal(chromeApi.permissions.request.mock.calls.length, 1);

    finishPermission();
    startButton.dispatchEvent(new dom.window.MouseEvent('click'));
    const starts = chromeApi.runtime.sendMessage.mock.calls.filter(
      (call) => call.arguments[0]?.action === 'start'
    );
    assert.equal(starts.length, 1);

    finishStart();
    assert.equal(startButton.disabled, false);
    assert.equal(document.getElementById('stopButton').disabled, true);
  });

  test('does not send start when site access is denied and re-enables Start', async () => {
    sendMessageResponse(chromeApi, { success: true });
    chromeApi.permissions.request.mock.mockImplementation((_permissions, callback) => {
      callback(false);
    });
    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;
    document.getElementById('crawlMode').checked = true;

    document.getElementById('startButton').click();
    await flushPopupClick();

    const starts = chromeApi.runtime.sendMessage.mock.calls.filter(
      (call) => call.arguments[0]?.action === 'start'
    );
    assert.equal(starts.length, 0);
    assert.deepEqual(chromeApi.runtime.sendMessage.mock.calls.at(-1).arguments[0], {
      action: 'cancel-armed-crawl',
      tabId: 1,
    });
    assert.equal(document.getElementById('status').textContent, 'Site access was not granted');
    assert.ok(document.getElementById('status').classList.contains('status-warning'));
    assert.equal(document.getElementById('startButton').disabled, false);
  });

  test('asks for the www pair of the open site', async () => {
    sendMessageResponse(chromeApi, { success: true });
    chromeApi.tabs.query.mock.mockImplementation(() =>
      Promise.resolve([{ id: 4, active: true, url: 'https://www.example.com/a' }])
    );
    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;
    document.getElementById('crawlMode').checked = true;

    document.getElementById('startButton').click();
    await flushPopupClick();

    const request = chromeApi.permissions.request.mock.calls[0].arguments;
    assert.deepEqual(request[0], {
      origins: [
        'http://www.example.com/*',
        'https://www.example.com/*',
        'http://example.com/*',
        'https://example.com/*',
      ],
    });
    assert.equal(typeof request[1], 'function');
  });

  test('asks only for the address itself on an IP host', async () => {
    sendMessageResponse(chromeApi, { success: true });
    for (const [url, host] of [
      ['http://127.0.0.1:8080/a', '127.0.0.1'],
      ['http://[::1]:8080/a', '[::1]'],
    ]) {
      chromeApi.permissions.request.mock.resetCalls();
      chromeApi.tabs.query.mock.mockImplementation(() =>
        Promise.resolve([{ id: 5, active: true, url }])
      );
      const dom = await loadPopup(chromeApi);
      dom.window.document.getElementById('crawlMode').checked = true;
      dom.window.document.getElementById('startButton').click();
      await flushPopupClick();

      const request = chromeApi.permissions.request.mock.calls[0].arguments;
      assert.deepEqual(request[0], { origins: [`http://${host}/*`, `https://${host}/*`] });
    }
  });

  test('disables start on a non-http page', async () => {
    chromeApi.tabs.query.mock.mockImplementation(() =>
      Promise.resolve([{ id: 1, active: true, url: 'chrome://extensions' }])
    );
    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;

    assert.equal(document.getElementById('status').textContent, 'Open a normal web page first');
    assert.equal(document.getElementById('startButton').disabled, true);
  });

  test('restores a running task including progress, failures, logs, and disabled copy button', async () => {
    chromeApi.runtime.sendMessage.mock.mockImplementation((message, callback) => {
      const response =
        message?.action === 'status'
          ? {
              success: true,
              running: true,
              tone: 'info',
              status: 'Scraping',
              processed: 2,
              total: 50,
              failed: 1,
              logs: ['Captured https://example.com/a', 'Failed https://example.com/b'],
              hasMarkdown: false,
            }
          : { success: true };
      if (typeof callback === 'function') {
        callback(response);
      }
      return Promise.resolve(response);
    });
    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;

    assert.equal(document.getElementById('startButton').disabled, true);
    assert.equal(document.getElementById('stopButton').disabled, false);
    assert.equal(document.getElementById('status').textContent, 'Scraping');
    assert.ok(document.getElementById('status').classList.contains('status-info'));
    assert.equal(document.getElementById('processed').textContent, '2');
    assert.equal(document.getElementById('total').textContent, '50');
    assert.equal(document.getElementById('failed').textContent, '1');
    assert.equal(document.getElementById('progressBar').value, 2);
    assert.equal(document.getElementById('progressBar').max, 50);
    assert.equal(document.getElementById('copyButton').disabled, true);
    assert.ok(
      document.getElementById('debugLog').textContent.includes('Captured https://example.com/a')
    );
  });

  test('restores completed summary and copy button state when popup reopens', async () => {
    chromeApi.runtime.sendMessage.mock.mockImplementation((message, callback) => {
      const response =
        message?.action === 'status'
          ? {
              success: true,
              running: false,
              tone: 'success',
              status: 'Scraping complete example.md',
              processed: 3,
              total: 3,
              failed: 1,
              logs: ['Captured https://example.com', 'Download started: example.md'],
              hasMarkdown: true,
            }
          : { success: true };
      callback(response);
      return undefined;
    });

    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;

    assert.equal(document.getElementById('startButton').disabled, false);
    assert.equal(document.getElementById('stopButton').disabled, true);
    assert.equal(document.getElementById('status').textContent, 'Scraping complete example.md');
    assert.ok(document.getElementById('status').classList.contains('status-success'));
    assert.equal(document.getElementById('processed').textContent, '3');
    assert.equal(document.getElementById('total').textContent, '3');
    assert.equal(document.getElementById('failed').textContent, '1');
    assert.equal(document.getElementById('progressBar').value, 3);
    assert.equal(document.getElementById('progressBar').max, 3);
    assert.equal(document.getElementById('copyButton').disabled, false);
    assert.ok(
      document.getElementById('debugLog').textContent.includes('Download started: example.md')
    );
  });

  test('keeps copyButton disabled with helpful tooltip when completed output is too large', async () => {
    chromeApi.runtime.sendMessage.mock.mockImplementation((message, callback) => {
      callback(
        message?.action === 'status'
          ? {
              success: true,
              running: false,
              tone: 'success',
              status: 'Scraping complete huge.md',
              processed: 20,
              total: 20,
              failed: 0,
              logs: [],
              hasMarkdown: false,
            }
          : { success: true }
      );
      return undefined;
    });

    const dom = await loadPopup(chromeApi);
    const copyButton = dom.window.document.getElementById('copyButton');

    assert.equal(copyButton.disabled, true);
    assert.match(copyButton.title, /too large/i);
  });

  test('shows the crawl warning and activates crawlSettings only while crawl is checked', async () => {
    sendMessageResponse(chromeApi, { success: true });
    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;

    const warning = document.getElementById('crawlWarning');
    const crawlSettings = document.getElementById('crawlSettings');
    assert.equal(document.getElementById('crawlMode').checked, false);
    assert.equal(warning.hidden, true);
    assert.ok(crawlSettings.disabled);

    document.getElementById('crawlMode').checked = true;
    document.getElementById('crawlMode').dispatchEvent(new dom.window.Event('change'));
    assert.equal(warning.hidden, false);
    assert.equal(crawlSettings.disabled, false);
    document.getElementById('startButton').click();
    assert.ok(crawlSettings.disabled);
    assert.ok(document.getElementById('maxDepth').matches(':disabled'));
    assert.ok(warning.textContent.includes('A link can change your account or log you out.'));
  });

  test('keeps start disabled after stop until the task is done and updates progress/copy', async () => {
    sendMessageResponse(chromeApi, { success: true });
    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;

    document.getElementById('startButton').click();
    await flushPopupClick();
    document.getElementById('stopButton').click();
    await flushPopupClick();

    assert.equal(document.getElementById('startButton').disabled, true);
    assert.equal(document.getElementById('stopButton').disabled, false);
    assert.ok(document.getElementById('debugLog').textContent.includes('Stop requested by user.'));

    const port = chromeApi.runtime.connect.mock.calls.at(-1).result;
    const listener = port.onMessage.addListener.mock.calls[0].arguments[0];
    listener({
      done: true,
      tone: 'info',
      status: 'Stopped. Saved 1 page(s).',
      processed: 1,
      total: 1,
      failed: 2,
      hasMarkdown: true,
    });

    assert.equal(document.getElementById('status').textContent, 'Stopped. Saved 1 page(s).');
    assert.ok(document.getElementById('status').classList.contains('status-info'));
    assert.equal(document.getElementById('startButton').disabled, false);
    assert.equal(document.getElementById('stopButton').disabled, true);
    assert.equal(document.getElementById('failed').textContent, '2');
    assert.equal(document.getElementById('progressBar').value, 1);
    assert.equal(document.getElementById('copyButton').disabled, false);
  });

  test('resets to Ready when stop returns No active task', async () => {
    sendMessageResponse(chromeApi, { success: false, error: 'No active task' });
    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;

    document.getElementById('startButton').disabled = true;
    document.getElementById('stopButton').disabled = false;
    document.getElementById('stopButton').click();
    await flushPopupClick();

    assert.equal(document.getElementById('startButton').disabled, false);
    assert.equal(document.getElementById('stopButton').disabled, true);
    assert.equal(document.getElementById('status').textContent, 'Ready');
  });

  test('keeps running state when stop fails with another error', async () => {
    sendMessageResponse(chromeApi, { success: false, error: 'Background busy' });
    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;

    document.getElementById('startButton').disabled = true;
    document.getElementById('stopButton').disabled = false;
    document.getElementById('stopButton').click();
    await flushPopupClick();

    assert.equal(document.getElementById('startButton').disabled, true);
    assert.equal(document.getElementById('stopButton').disabled, false);
    assert.ok(
      document.getElementById('status').textContent.includes('Error stopping task: Background busy')
    );
    assert.ok(
      document
        .getElementById('debugLog')
        .textContent.includes('Error stopping task: Background busy')
    );
  });

  test('handles chrome.runtime.lastError in status, start, stop, and get-last-markdown', async () => {
    chromeApi.runtime.sendMessage.mock.mockImplementation((message, callback) => {
      if (message?.action === 'status') {
        chromeApi.runtime.lastError = { message: 'SW sleeping' };
        callback(undefined);
        chromeApi.runtime.lastError = null;
        return undefined;
      }
      if (message?.action === 'start') {
        chromeApi.runtime.lastError = { message: 'Start channel closed' };
        callback(undefined);
        chromeApi.runtime.lastError = null;
        return undefined;
      }
      if (message?.action === 'stop') {
        chromeApi.runtime.lastError = { message: 'Stop channel closed' };
        callback(undefined);
        chromeApi.runtime.lastError = null;
        return undefined;
      }
      if (message?.action === 'get-last-markdown') {
        chromeApi.runtime.lastError = { message: 'Copy channel closed' };
        callback(undefined);
        chromeApi.runtime.lastError = null;
        return undefined;
      }
      callback({ success: true });
      return undefined;
    });

    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;

    assert.ok(document.getElementById('debugLog').textContent.includes('SW sleeping'));
    assert.equal(document.getElementById('startButton').disabled, false);

    document.getElementById('startButton').click();
    await flushPopupClick();
    assert.equal(document.getElementById('startButton').disabled, false);
    assert.ok(document.getElementById('status').textContent.includes('Start channel closed'));

    document.getElementById('stopButton').disabled = false;
    document.getElementById('stopButton').click();
    await flushPopupClick();
    assert.ok(document.getElementById('status').textContent.includes('Stop channel closed'));

    document.getElementById('copyButton').disabled = false;
    document.getElementById('copyButton').click();
    await flushPopupClick();
    assert.ok(document.getElementById('status').textContent.includes('Copy channel closed'));
  });

  test('logs disconnect, re-queries status, and recovers Start on port.onDisconnect', async () => {
    let statusCalls = 0;
    chromeApi.runtime.sendMessage.mock.mockImplementation((message, callback) => {
      if (message?.action === 'status') {
        statusCalls += 1;
        callback(
          statusCalls === 1
            ? {
                success: true,
                running: true,
                tone: 'info',
                status: 'Scraping',
                processed: 1,
                total: 5,
              }
            : { success: true, running: false, status: 'Ready', processed: 0, total: 0 }
        );
        return undefined;
      }
      callback({ success: true });
      return undefined;
    });

    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;
    assert.equal(document.getElementById('startButton').disabled, true);

    const port = chromeApi.runtime.connect.mock.calls.at(-1).result;
    const onDisconnect = port.onDisconnect.addListener.mock.calls[0].arguments[0];
    onDisconnect();
    await flushPopupClick();

    assert.equal(statusCalls, 2);
    assert.equal(document.getElementById('startButton').disabled, false);
    assert.equal(document.getElementById('stopButton').disabled, true);
    assert.equal(document.getElementById('status').textContent, 'Ready');
    assert.ok(document.getElementById('debugLog').textContent.includes('Background connection'));
  });

  test('copies Markdown to clipboard and handles clipboard failures cleanly', async () => {
    chromeApi.runtime.sendMessage.mock.mockImplementation((message, callback) => {
      if (message?.action === 'status') {
        callback({
          success: true,
          running: false,
          tone: 'success',
          status: 'Scraping complete page.md',
          processed: 1,
          total: 1,
          failed: 0,
          hasMarkdown: true,
        });
        return undefined;
      }
      if (message?.action === 'get-last-markdown') {
        callback({ success: true, markdown: '# Example\n\nBody text.' });
        return undefined;
      }
      callback({ success: true });
      return undefined;
    });

    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;
    let copiedText = null;
    dom.window.navigator.clipboard = {
      writeText: async (text) => {
        copiedText = text;
      },
    };

    document.getElementById('copyButton').click();
    await flushPopupClick();

    assert.equal(copiedText, '# Example\n\nBody text.');
    assert.equal(document.getElementById('status').textContent, 'Copied to clipboard');
    assert.ok(document.getElementById('status').classList.contains('status-success'));

    // Clipboard failure should be handled cleanly without unhandled rejection.
    dom.window.navigator.clipboard = {
      writeText: () => Promise.reject(new Error('Clipboard denied')),
    };
    document.getElementById('copyButton').click();
    await flushPopupClick();

    assert.ok(document.getElementById('status').textContent.includes('Clipboard denied'));
    assert.ok(document.getElementById('status').classList.contains('status-error'));
  });

  test('disables copyButton when get-last-markdown reports output unavailable', async () => {
    chromeApi.runtime.sendMessage.mock.mockImplementation((message, callback) => {
      if (message?.action === 'status') {
        callback({
          success: true,
          running: false,
          tone: 'success',
          status: 'Scraping complete page.md',
          processed: 1,
          total: 1,
          hasMarkdown: true,
        });
        return undefined;
      }
      if (message?.action === 'get-last-markdown') {
        callback({ success: false, error: 'No copyable output available' });
        return undefined;
      }
      callback({ success: true });
      return undefined;
    });

    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;
    assert.equal(document.getElementById('copyButton').disabled, false);

    document.getElementById('copyButton').click();
    await flushPopupClick();

    assert.equal(document.getElementById('copyButton').disabled, true);
    assert.equal(document.getElementById('status').textContent, 'No copyable output available');
  });

  test('caps #debugLog at 200 lines', async () => {
    sendMessageResponse(chromeApi, { success: true });
    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;

    const port = chromeApi.runtime.connect.mock.calls.at(-1).result;
    const onMessage = port.onMessage.addListener.mock.calls[0].arguments[0];
    for (let i = 1; i <= 250; i += 1) {
      onMessage({ debug: `Line ${i}` });
    }

    const lines = document.getElementById('debugLog').textContent.trimEnd().split('\n');
    assert.equal(lines.length, 200);
    assert.equal(lines[0], 'Line 51');
    assert.equal(lines[199], 'Line 250');
  });

  test('works cleanly with a minimal DOM fixture missing optional elements', async () => {
    sendMessageResponse(chromeApi, { success: true });
    const dom = await loadPopup(chromeApi, MINIMAL_POPUP_HTML);
    const { document } = dom.window;

    document.getElementById('startButton').click();
    await flushPopupClick();

    const startCall = chromeApi.runtime.sendMessage.mock.calls.find(
      (call) => call.arguments[0]?.action === 'start'
    );
    assert.equal(startCall.arguments[0].settings.maxDepth, 0);
    assert.equal(document.getElementById('startButton').disabled, true);

    const port = chromeApi.runtime.connect.mock.calls.at(-1).result;
    const onMessage = port.onMessage.addListener.mock.calls[0].arguments[0];
    onMessage({
      done: true,
      tone: 'success',
      status: 'Scraping complete test.md',
      processed: 1,
      total: 1,
      failed: 0,
      hasMarkdown: true,
    });
    assert.equal(document.getElementById('startButton').disabled, false);
  });

  test('clears #debugLog and internal log buffer when clearLogButton is clicked', async () => {
    sendMessageResponse(chromeApi, { success: true });
    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;

    const port = chromeApi.runtime.connect.mock.calls.at(-1).result;
    const onMessage = port.onMessage.addListener.mock.calls[0].arguments[0];
    onMessage({ debug: 'First entry' });
    assert.ok(document.getElementById('debugLog').textContent.includes('First entry'));

    document.getElementById('clearLogButton').click();
    assert.equal(document.getElementById('debugLog').textContent, '');

    onMessage({ debug: 'Second entry' });
    assert.equal(document.getElementById('debugLog').textContent, 'Second entry\n');
  });

  test('logs fallback message when runtime.connect throws', async () => {
    chromeApi.runtime.connect.mock.mockImplementation(() => {
      throw new Error('Extension context invalidated');
    });
    sendMessageResponse(chromeApi, { success: true });

    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;

    assert.ok(
      document
        .getElementById('debugLog')
        .textContent.includes('Real-time status updates unavailable - background connection failed')
    );
  });

  test('handles Start and Stop clicks before activeTab loads and logs tabs.query rejection', async () => {
    chromeApi.tabs.query.mock.mockImplementation(() => new Promise(() => undefined));
    const dom = new JSDOM(`<!doctype html><body>${POPUP_HTML}</body>`, {
      url: 'https://example.com/',
    });
    initPopup(dom.window.document, chromeApi);
    const { document } = dom.window;

    document.getElementById('startButton').click();
    assert.equal(document.getElementById('status').textContent, 'Open a normal web page first');
    assert.ok(document.getElementById('debugLog').textContent.includes('Error: No active tab'));

    document.getElementById('stopButton').disabled = false;
    document.getElementById('stopButton').click();
    assert.equal(document.getElementById('status').textContent, 'Error: No active tab found');

    const failChrome = createChromeMock();
    failChrome.tabs.query.mock.mockImplementation(() =>
      Promise.reject(new Error('Tabs API error'))
    );
    const failDom = await loadPopup(failChrome);
    assert.ok(
      failDom.window.document
        .getElementById('debugLog')
        .textContent.includes('Error subscribing to updates: Tabs API error')
    );
  });

  test('reports error cleanly when Clipboard API is unavailable', async () => {
    chromeApi.runtime.sendMessage.mock.mockImplementation((message, callback) => {
      if (message?.action === 'status') {
        callback({
          success: true,
          running: false,
          tone: 'success',
          status: 'Scraping complete page.md',
          processed: 1,
          total: 1,
          hasMarkdown: true,
        });
        return undefined;
      }
      if (message?.action === 'get-last-markdown') {
        callback({ success: true, markdown: '# Heading' });
        return undefined;
      }
      callback({ success: true });
      return undefined;
    });

    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;
    Object.defineProperty(dom.window.navigator, 'clipboard', {
      value: undefined,
      configurable: true,
    });

    document.getElementById('copyButton').click();
    await flushPopupClick();

    assert.equal(document.getElementById('status').textContent, 'Clipboard access is unavailable');
    assert.ok(document.getElementById('status').classList.contains('status-error'));
  });

  test('ignores stale in-flight status during permissions.request and refreshes when task already exists', async () => {
    let finishInitialStatus;
    let finishPermission;
    let statusCalls = 0;

    chromeApi.permissions.request.mock.mockImplementation((_permissions, callback) => {
      finishPermission = () => callback(true);
    });
    chromeApi.runtime.sendMessage.mock.mockImplementation((message, callback) => {
      if (message?.action === 'status') {
        statusCalls += 1;
        if (statusCalls === 1) {
          finishInitialStatus = () =>
            callback({ success: true, running: false, status: 'Ready', processed: 0, total: 0 });
          return undefined;
        }
        callback({
          success: true,
          running: true,
          tone: 'info',
          status: 'Scraping',
          processed: 2,
          total: 5,
          failed: 0,
          hasMarkdown: false,
        });
        return undefined;
      }
      if (message?.action === 'start') {
        callback({ success: false, error: 'A task already exists for this tab' });
        return undefined;
      }
      callback({ success: true });
      return undefined;
    });

    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;
    document.getElementById('crawlMode').checked = true;
    const startButton = document.getElementById('startButton');
    const stopButton = document.getElementById('stopButton');

    assert.equal(typeof finishInitialStatus, 'function');
    startButton.click();
    assert.equal(startButton.disabled, true);

    // Late idle status response arrives while permission dialog is still open.
    finishInitialStatus();
    assert.equal(startButton.disabled, true);
    startButton.dispatchEvent(new dom.window.MouseEvent('click'));
    assert.equal(chromeApi.permissions.request.mock.calls.length, 1);

    // Permission granted -> background reports a task already exists -> popup refreshes running state.
    finishPermission();
    await flushPopupClick();

    assert.equal(statusCalls, 2);
    assert.equal(startButton.disabled, true);
    assert.equal(stopButton.disabled, false);
    assert.equal(document.getElementById('status').textContent, 'Scraping');
    assert.equal(document.getElementById('processed').textContent, '2');
  });

  test('reconnects port on Start after port.onDisconnect and receives live updates and done', async () => {
    sendMessageResponse(chromeApi, { success: true });
    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;

    const firstPort = chromeApi.runtime.connect.mock.calls.at(-1).result;
    const onDisconnect = firstPort.onDisconnect.addListener.mock.calls[0].arguments[0];
    onDisconnect();
    await flushPopupClick();

    const connectCountBeforeStart = chromeApi.runtime.connect.mock.calls.length;
    document.getElementById('startButton').click();
    await flushPopupClick();

    assert.equal(chromeApi.runtime.connect.mock.calls.length, connectCountBeforeStart + 1);
    const reconnectedPort = chromeApi.runtime.connect.mock.calls.at(-1).result;
    assert.equal(
      reconnectedPort.postMessage.mock.calls.some(
        (call) => call.arguments[0]?.action === 'subscribe' && call.arguments[0]?.tabId === 1
      ),
      true
    );

    const onMessage = reconnectedPort.onMessage.addListener.mock.calls[0].arguments[0];
    onMessage({ status: 'Scraped 1 page(s)', processed: 1, total: 2, failed: 0 });
    assert.equal(document.getElementById('status').textContent, 'Scraped 1 page(s)');
    assert.equal(document.getElementById('processed').textContent, '1');

    onMessage({
      done: true,
      tone: 'success',
      status: 'Scraping complete reconnected.md',
      processed: 2,
      total: 2,
      failed: 0,
      hasMarkdown: true,
    });
    assert.equal(document.getElementById('startButton').disabled, false);
    assert.equal(document.getElementById('stopButton').disabled, true);
    assert.equal(document.getElementById('copyButton').disabled, false);
  });

  test('styles Scraping complete with domain containing error as status-success', async () => {
    chromeApi.runtime.sendMessage.mock.mockImplementation((message, callback) => {
      if (message?.action === 'status') {
        callback({
          success: true,
          running: false,
          tone: 'success',
          status: 'Scraping complete errors.example.com_2026.md',
          processed: 1,
          total: 1,
          failed: 0,
          hasMarkdown: true,
        });
        return undefined;
      }
      callback({ success: true });
      return undefined;
    });

    const dom = await loadPopup(chromeApi);
    const statusEl = dom.window.document.getElementById('status');

    assert.equal(statusEl.textContent, 'Scraping complete errors.example.com_2026.md');
    assert.equal(statusEl.classList.contains('status-success'), true);
    assert.equal(statusEl.classList.contains('status-error'), false);
  });

  test('restores original status cleanly after rapid double-click on Copy Markdown', async (t) => {
    chromeApi.runtime.sendMessage.mock.mockImplementation((message, callback) => {
      if (message?.action === 'status') {
        callback({
          success: true,
          running: false,
          tone: 'success',
          status: 'Scraping complete page.md',
          processed: 1,
          total: 1,
          failed: 0,
          hasMarkdown: true,
        });
        return undefined;
      }
      if (message?.action === 'get-last-markdown') {
        callback({ success: true, markdown: '# Title\n\nBody' });
        return undefined;
      }
      callback({ success: true });
      return undefined;
    });

    const dom = await loadPopup(chromeApi);
    const { document } = dom.window;
    dom.window.navigator.clipboard = {
      writeText: async () => undefined,
    };

    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
    };

    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      document.getElementById('copyButton').click();
      await flushMicrotasks();
      assert.equal(document.getElementById('status').textContent, 'Copied to clipboard');

      t.mock.timers.tick(500);
      document.getElementById('copyButton').click();
      await flushMicrotasks();
      assert.equal(document.getElementById('status').textContent, 'Copied to clipboard');

      // Advancing past the first timer's original 2000ms mark still shows Copied to clipboard.
      t.mock.timers.tick(1600);
      assert.equal(document.getElementById('status').textContent, 'Copied to clipboard');

      // Advancing past the second timer's 2000ms window restores the original status cleanly.
      t.mock.timers.tick(500);
      assert.equal(document.getElementById('status').textContent, 'Scraping complete page.md');
      assert.equal(document.getElementById('status').classList.contains('status-success'), true);
    } finally {
      t.mock.timers.reset();
    }
  });
});
