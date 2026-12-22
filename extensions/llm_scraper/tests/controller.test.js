import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installBackground } from '../src/background/controller.js';
import { TaskManager } from '../src/background/taskManager.js';
import { createChromeMock } from './chrome-mock.js';
import { ensureOffscreenDocument } from '../src/background/offscreenDoc.js';
import { handleOffscreenMessage } from '../src/offscreen/offscreen.js';

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  }
  throw new Error('condition was not met');
}

function dispatch(listener, message, sender = { id: chrome.runtime.id }) {
  let response;
  listener(message, sender, (value) => {
    response = value;
  });
  return response;
}

function lastCallArg(fn) {
  const { calls } = fn.mock;
  return calls[calls.length - 1].arguments[0];
}

function includesPartial(items, expected) {
  return items.some((item) => {
    try {
      assert.partialDeepStrictEqual(item, expected);
      return true;
    } catch {
      return false;
    }
  });
}

describe('background controller', () => {
  let downloads;
  let messages;
  let blobs;

  // Routes background messages to the real offscreen handler.
  const urlApi = {
    createObjectURL: (blob) => {
      const url = `blob:chrome-extension://ext-test/${blobs.size}`;
      blobs.set(url, blob);
      return url;
    },
    revokeObjectURL: () => undefined,
  };
  const downloadedText = (index = 0) => {
    const { url } = downloads[index];
    return url.startsWith('blob:')
      ? blobs.get(url).text()
      : Buffer.from(url.split(',')[1], 'base64').toString();
  };

  beforeEach(() => {
    downloads = [];
    messages = [];
    blobs = new Map();
    globalThis.chrome = createChromeMock();
    chrome.runtime.sendMessage.mock.mockImplementation(async (message) => {
      messages.push(message);
      return handleOffscreenMessage(message, { id: chrome.runtime.id }, chrome.runtime.id, urlApi);
    });
    chrome.downloads.download.mock.mockImplementation((options) => {
      downloads.push(options);
      return Promise.resolve(1);
    });
  });

  describe('crawl permission requests', () => {
    const tabId = 7;
    const url = 'https://example.com';
    const origins = ['https://example.com/*', 'http://example.com/*'];
    const settings = { crawlMode: true, maxPages: 8 };
    const arm = { action: 'arm-crawl', tabId, url, origins, settings };
    const start = { action: 'start', tabId, startingUrl: url, settings };
    const cancel = { action: 'cancel-armed-crawl', tabId };
    let receive;
    let grant;
    let manager;
    let scrape;

    beforeEach((t) => {
      scrape = t.mock.fn(async () => true);
      manager = installBackground(chrome, { scraper: { scrape } }).taskManager;
      receive = lastCallArg(chrome.runtime.onMessage.addListener);
      grant = lastCallArg(chrome.permissions.onAdded.addListener);
      assert.deepEqual(dispatch(receive, arm), { success: true });
    });

    test('starts once when the popup replies during the tab lookup', async () => {
      grant({ origins });
      assert.deepEqual(dispatch(receive, start), { success: true });
      await waitFor(() => manager.getTask(tabId) === null);
      grant({ origins });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(scrape.mock.callCount(), 1);
    });

    test('ignores unrelated grants and starts once after all requested access is available', async () => {
      grant({ origins: ['https://other.example/*'] });
      assert.equal(chrome.tabs.get.mock.callCount(), 0);
      grant({ origins: [origins[0]] });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(scrape.mock.callCount(), 0);
      chrome.permissions.contains.mock.mockImplementation(async () => true);
      grant({ origins: [origins[1]] });
      grant({ origins: [origins[1]] });
      await waitFor(() => scrape.mock.callCount() > 0 && !manager.getTask(tabId));
      assert.equal(scrape.mock.callCount(), 1);
      assert.equal(lastCallArg(scrape).settings.maxPages, 8);
      assert.equal(lastCallArg(scrape).settings.crawlMode, true);
    });

    test('discards requests on denial, navigation, or tab removal, even during lookup', async () => {
      for (const clear of [
        () => dispatch(receive, cancel),
        () =>
          lastCallArg(chrome.tabs.onUpdated.addListener)(tabId, { url: 'https://example.com/b' }),
        () => lastCallArg(chrome.tabs.onRemoved.addListener)(tabId),
      ]) {
        dispatch(receive, arm);
        grant({ origins });
        clear();
        grant({ origins });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(scrape.mock.callCount(), 0);
      }
    });

    test('expires after 25 seconds even if the worker timer is delayed', async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      dispatch(receive, arm);
      t.mock.timers.tick(25_000);
      grant({ origins });
      assert.equal(chrome.tabs.get.mock.callCount(), 0);
    });

    for (const reason of ['closed tab', 'changed URL', 'active task']) {
      test(`discards a granted request on failure (${reason})`, async () => {
        if (reason === 'closed tab') {
          chrome.tabs.get.mock.mockImplementationOnce(async () => {
            throw new Error('No such tab');
          });
        } else if (reason === 'changed URL') {
          chrome.tabs.get.mock.mockImplementationOnce(async () => ({
            url: 'https://example.com/other',
          }));
        } else {
          manager.createTask(tabId, url, settings);
        }
        grant({ origins });
        await new Promise((resolve) => setImmediate(resolve));
        manager.removeTask(tabId);
        grant({ origins });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(scrape.mock.callCount(), 0);
      });
    }

    test('rejects arm and cancellation from foreign extensions and tabs', () => {
      for (const sender of [
        { id: 'other-extension' },
        { id: chrome.runtime.id, tab: { id: 99 } },
      ]) {
        for (const message of [arm, cancel]) {
          assert.deepEqual(dispatch(receive, message, sender), {
            success: false,
            error: 'Rejected sender',
          });
        }
      }
    });
  });

  test('finishes each bounded depth before following longer routes to shared pages', async () => {
    const routes = {
      '/': ['/fast', '/slow'],
      '/fast': ['/detour'],
      '/slow': ['/shared'],
      '/detour': ['/shared'],
      '/shared': ['/leaf'],
    };
    const { taskManager, processTask } = installBackground(chrome, {
      scraper: {
        async scrape(task, url) {
          const path = new URL(url).pathname;
          if (path === '/slow') {
            await new Promise((resolve) => setImmediate(resolve));
          }
          task.addContent(url, { title: path, textContent: path });
          for (const link of routes[path] ?? []) {
            task.addToQueue(new URL(link, url).href, task.getDepth(url) + 1);
          }
        },
      },
    });
    const task = taskManager.createTask(3, 'https://example.com/', {
      maxDepth: 3,
      concurrency: 3,
      crawlMode: true,
    });
    await processTask(task);
    assert.equal(task.getDepth('https://example.com/shared'), 2);
    assert.ok(task.contentMap.has('https://example.com/leaf'));
  });

  for (const state of ['complete', 'interrupted', 'timeout']) {
    test(`holds the large download URL until ${state}`, async (t) => {
      chrome.downloads.search.mock.mockImplementation(async () => [{ state: 'in_progress' }]);
      const { taskManager, processTask } = installBackground(chrome, {
        scraper: {
          async scrape(task, url) {
            task.addContent(url, { title: 'Wide', textContent: '😀'.repeat(530_000) });
          },
        },
      });
      const task = taskManager.createTask(6, 'https://example.com/', {});
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const run = processTask(task);
      await new Promise((resolve) => setImmediate(resolve));
      const change = lastCallArg(chrome.downloads.onChanged.addListener);
      change({ id: 2, state: { current: 'complete' } });
      change({ id: 1, state: { current: 'in_progress' } });
      t.mock.timers.tick(24_999);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(chrome.offscreen.isOpen(), true);
      assert.ok(!messages.some(({ action }) => action === 'revoke-download-url'));
      if (state === 'timeout') {
        t.mock.timers.tick(1);
      } else {
        change({ id: 1, state: { current: state } });
      }
      await run;
      assert.equal(lastCallArg(chrome.downloads.onChanged.removeListener), change);
      assert.equal(messages.at(-1).action, 'revoke-download-url');
      assert.equal(chrome.offscreen.isOpen(), false);
      assert.equal(taskManager.getSummary(6).tone, state === 'interrupted' ? 'error' : 'success');
    });
  }

  test('clears tab history on navigation and never restores it after closing mid-run', async () => {
    const { taskManager, processTask } = installBackground(chrome);
    const start = () => processTask(taskManager.createTask(4, 'https://example.com/', {}));
    const update = lastCallArg(chrome.tabs.onUpdated.addListener);
    await start();
    update(4, { status: 'complete' });
    assert.equal(taskManager.getSummary(4).url, 'https://example.com/');
    assert.ok(taskManager.getLastMarkdown(4));
    update(4, { url: 'https://example.com/next' });
    assert.equal(taskManager.getSummary(4), null);
    assert.equal(taskManager.getLastMarkdown(4), null);
    await start();
    assert.equal(taskManager.getLastMarkdown(4, 'https://another.example/'), null);
    assert.equal(taskManager.getSummary(4), null);
    const pending = start();
    lastCallArg(chrome.tabs.onRemoved.addListener)(4);
    await pending;
    assert.equal(taskManager.getSummary(4), null);
    assert.equal(taskManager.getLastMarkdown(4), null);
  });

  test('saves a partial file after in-flight work finishes', async () => {
    let releaseSecond;
    const taskManager = new TaskManager();
    const scraper = {
      async scrape(task, url) {
        task.inProgress += 1;
        try {
          if (url.endsWith('/second')) {
            await new Promise((resolve) => {
              releaseSecond = resolve;
            });
            if (task.abort) {
              return false;
            }
          }
          task.addContent(url, {
            title: url.endsWith('/second') ? 'Second' : 'First',
            textContent: url.endsWith('/second') ? 'second body' : 'first body',
          });
          if (!url.endsWith('/second')) {
            task.addToQueue('https://example.com/second');
          }
          return true;
        } finally {
          task.inProgress = Math.max(0, task.inProgress - 1);
          task.attempts += 1;
        }
      },
    };

    installBackground(chrome, { taskManager, scraper });
    const listener = chrome.runtime.onMessage.addListener.mock.calls[0].arguments[0];
    const started = dispatch(listener, {
      action: 'start',
      tabId: 7,
      startingUrl: 'https://example.com/first',
      settings: { maxPages: 5, concurrency: 1, crawlMode: true },
    });

    assert.deepEqual(started, { success: true });
    await waitFor(() => typeof releaseSecond === 'function');

    const stopped = dispatch(listener, { action: 'stop', tabId: 7 });
    assert.deepEqual(stopped, { success: true });
    assert.notEqual(taskManager.getTask(7), null);
    assert.equal(taskManager.getTask(7).signal.aborted, true);
    assert.equal(downloads.length, 0);

    releaseSecond();
    await waitFor(() => taskManager.getTask(7) === null);

    assert.equal(downloads.length, 1);
    assert.ok(downloads[0].url.startsWith('data:text/markdown;charset=utf-8;base64,'));
    const text = await downloadedText();
    assert.ok(text.includes('first body'));
    assert.equal(text.includes('second body'), false);
    assert.equal(chrome.offscreen.createDocument.mock.callCount(), 0);
  });

  test('reports scraping complete after the last page', async () => {
    const taskManager = new TaskManager();
    const statuses = [];
    const originalSend = taskManager.sendStatus.bind(taskManager);
    taskManager.sendStatus = (taskId, data) => {
      statuses.push(data);
      originalSend(taskId, data);
    };
    const scraper = {
      async scrape(task, url) {
        task.addContent(url, { title: 'Done', textContent: 'all done' });
        return true;
      },
    };

    installBackground(chrome, { taskManager, scraper });
    const listener = lastCallArg(chrome.runtime.onMessage.addListener);
    dispatch(listener, {
      action: 'start',
      tabId: 3,
      startingUrl: 'https://example.com/only',
      settings: { maxPages: 1, concurrency: 1, crawlMode: false },
    });

    await waitFor(() => taskManager.getTask(3) === null);
    const done = statuses.find((data) => data.done);
    assert.equal(done.processed, 1);
    assert.equal(done.tone, 'success');
    assert.equal(done.total, 1);
    assert.equal(done.status.startsWith('Scraping complete'), true);
    assert.ok(done.status.includes('.md'));
    assert.equal(downloads.length, 1);
    assert.ok(downloads[0].url.startsWith('data:text/markdown;charset=utf-8;base64,'));
  });

  test('retries a rejected filename with the same captured data URL', async () => {
    chrome.downloads.download.mock.mockImplementationOnce(
      () => Promise.reject(new Error('Invalid filename')),
      0
    );
    const taskManager = new TaskManager();
    const { processTask } = installBackground(chrome, {
      taskManager,
      scraper: {
        async scrape(task, url) {
          task.addContent(url, { title: 'Kept', textContent: 'Captured text survives' });
          return true;
        },
      },
    });
    const task = taskManager.createTask(60, 'https://example.com/', { maxPages: 1 });
    await processTask(task);
    assert.equal(chrome.downloads.download.mock.callCount(), 2);
    const [first, second] = chrome.downloads.download.mock.calls.map((call) => call.arguments[0]);
    assert.equal(first.url, second.url);
    assert.equal(second.filename, 'scraped-pages.md');
    assert.ok((await downloadedText()).includes('Captured text survives'));
    assert.equal(
      messages.filter((message) => message.action === 'append-download-chunk').length,
      0
    );
  });

  test('reports that no pages were saved', async () => {
    const taskManager = new TaskManager();
    const statuses = [];
    taskManager.sendStatus = (_taskId, data) => {
      statuses.push(data);
    };
    installBackground(chrome, {
      taskManager,
      scraper: { scrape: async () => false },
    });
    const listener = lastCallArg(chrome.runtime.onMessage.addListener);
    dispatch(listener, {
      action: 'start',
      tabId: 4,
      startingUrl: 'https://example.com/empty',
      settings: { maxPages: 1, concurrency: 1 },
    });

    await waitFor(() => statuses.some((data) => data.done));
    assert.equal(includesPartial(statuses, { done: true, status: 'No pages saved' }), true);
    assert.equal(downloads.length, 0);
  });

  test('rejects invalid control messages', () => {
    installBackground(chrome, {
      taskManager: new TaskManager(),
      scraper: { scrape: async () => false },
    });
    const listener = lastCallArg(chrome.runtime.onMessage.addListener);

    assert.deepEqual(dispatch(listener, null), {
      success: false,
      error: 'Invalid message payload',
    });
    assert.deepEqual(dispatch(listener, { action: 'start', tabId: 'x' }), {
      success: false,
      error: 'Missing task parameters',
    });
    assert.equal(
      dispatch(listener, { action: 'start', tabId: 1, startingUrl: 'chrome://extensions' }).success,
      false
    );
    assert.deepEqual(dispatch(listener, { action: 'stop', tabId: 123 }), {
      success: false,
      error: 'No active task',
    });
    assert.equal(dispatch(listener, { action: 'parse-html', html: '<p>Hi</p>' }), undefined);
    assert.equal(dispatch(listener, { action: 'create-download-url' }), undefined);
    assert.deepEqual(dispatch(listener, { action: 'ping' }), { success: true });
    assert.deepEqual(dispatch(listener, { action: 'nope' }), {
      success: false,
      error: 'Unknown action',
    });
  });

  test('reports running, stopping, and post-completion status for the current tab', async () => {
    chrome.tabs.get.mock.mockImplementation(async () => ({ url: 'https://example.com/live' }));
    let releaseTask;
    const taskManager = new TaskManager();
    installBackground(chrome, {
      taskManager,
      scraper: {
        async scrape(task, url) {
          task.recordFailure('https://example.com/err', 'HTTP 404');
          task.recordSkip();
          await new Promise((resolve) => {
            releaseTask = resolve;
          });
          task.addContent(url, { title: 'Live', textContent: 'Live markdown body' });
          return true;
        },
      },
    });
    const listener = lastCallArg(chrome.runtime.onMessage.addListener);

    assert.deepEqual(dispatch(listener, { action: 'status', tabId: 11 }), {
      success: true,
      running: false,
      stopping: false,
      status: 'Ready',
      tone: 'info',
      processed: 0,
      total: 0,
      failed: 0,
      skipped: 0,
      logs: [],
      hasMarkdown: false,
    });
    assert.deepEqual(dispatch(listener, { action: 'get-last-markdown', tabId: 11 }), {
      success: false,
      error: 'No copyable output available',
    });

    dispatch(listener, {
      action: 'start',
      tabId: 11,
      startingUrl: 'https://example.com/live',
      settings: { maxPages: 4, concurrency: 1, crawlMode: false },
    });
    await waitFor(() => typeof releaseTask === 'function');

    assert.partialDeepStrictEqual(dispatch(listener, { action: 'status', tabId: 11 }), {
      success: true,
      running: true,
      stopping: false,
      processed: 0,
      total: 1,
      failed: 1,
      skipped: 1,
      hasMarkdown: false,
    });

    dispatch(listener, { action: 'stop', tabId: 11 });
    assert.partialDeepStrictEqual(dispatch(listener, { action: 'status', tabId: 11 }), {
      success: true,
      running: true,
      stopping: true,
      status: 'Stopping task...',
    });

    releaseTask();
    await waitFor(() => taskManager.getTask(11) === null);

    const completed = dispatch(listener, { action: 'status', tabId: 11 });
    assert.partialDeepStrictEqual(completed, {
      success: true,
      running: false,
      stopping: false,
      processed: 1,
      total: 1,
      failed: 1,
      skipped: 1,
      hasMarkdown: true,
    });
    assert.ok(completed.logs.length > 0);

    const copyResponse = dispatch(listener, { action: 'get-last-markdown', tabId: 11 });
    assert.equal(copyResponse.success, true);
    assert.ok(copyResponse.markdown.includes('Live markdown body'));
    assert.ok(copyResponse.markdown.includes('# Failed Pages'));
    assert.ok(copyResponse.markdown.includes('https://example.com/err'));

    const onRemoved = lastCallArg(chrome.tabs.onRemoved.addListener);
    onRemoved(11);
    assert.deepEqual(dispatch(listener, { action: 'get-last-markdown', tabId: 11 }), {
      success: false,
      error: 'No copyable output available',
    });
    assert.equal(dispatch(listener, { action: 'status', tabId: 11 }).status, 'Ready');
  });

  test('does not start a task for a foreign or tab sender', () => {
    const taskManager = new TaskManager();
    installBackground(chrome, {
      taskManager,
      scraper: { scrape: async () => false },
    });
    const listener = lastCallArg(chrome.runtime.onMessage.addListener);
    const response = dispatch(
      listener,
      { action: 'start', tabId: 1, startingUrl: 'https://example.com/a' },
      { id: 'other-extension' }
    );

    assert.deepEqual(response, { success: false, error: 'Rejected sender' });
    assert.equal(taskManager.getTask(1), null);

    const tabResponse = dispatch(
      listener,
      { action: 'start', tabId: 1, startingUrl: 'https://example.com/a' },
      { id: chrome.runtime.id, tab: { id: 99 } }
    );
    assert.deepEqual(tabResponse, { success: false, error: 'Rejected sender' });
    assert.equal(taskManager.getTask(1), null);

    const noIdChrome = createChromeMock();
    noIdChrome.runtime.id = undefined;
    installBackground(noIdChrome, {
      taskManager: new TaskManager(),
      scraper: { scrape: async () => false },
    });
    const noIdListener = lastCallArg(noIdChrome.runtime.onMessage.addListener);
    assert.deepEqual(
      dispatch(
        noIdListener,
        { action: 'start', tabId: 1, startingUrl: 'https://example.com/a' },
        {}
      ),
      { success: false, error: 'Rejected sender' }
    );

    const connect = lastCallArg(chrome.runtime.onConnect.addListener);
    let listened = false;
    for (const sender of [{ id: 'other-extension' }, { id: chrome.runtime.id, tab: { id: 99 } }]) {
      connect({
        name: 'popup',
        sender,
        onMessage: {
          addListener: () => {
            listened = true;
          },
        },
        onDisconnect: { addListener: () => undefined },
      });
    }
    assert.equal(listened, false);
  });

  test('returns false synchronously when handling start', () => {
    const taskManager = new TaskManager();
    installBackground(chrome, {
      taskManager,
      scraper: { scrape: async () => false },
    });
    const listener = lastCallArg(chrome.runtime.onMessage.addListener);
    let response;
    const keepOpen = listener(
      {
        action: 'start',
        tabId: 15,
        startingUrl: 'https://example.com/sync',
        settings: { maxPages: 1, concurrency: 1 },
      },
      { id: chrome.runtime.id },
      (value) => {
        response = value;
      }
    );
    assert.equal(keepOpen, false);
    assert.deepEqual(response, { success: true });
  });

  test('reports a failed download, revokes the blob URL, and closes the offscreen document', async () => {
    chrome.downloads.download.mock.mockImplementationOnce(
      () => Promise.reject(new Error('disk full')),
      0
    );
    const taskManager = new TaskManager();
    const statuses = [];
    taskManager.sendStatus = (_taskId, data) => {
      statuses.push(data);
    };
    installBackground(chrome, {
      taskManager,
      scraper: {
        async scrape(task) {
          task.addContent('https://example.com/fail', {
            title: 'T',
            textContent: '😀'.repeat(530_000),
          });
          return true;
        },
      },
    });
    const listener = lastCallArg(chrome.runtime.onMessage.addListener);
    dispatch(listener, {
      action: 'start',
      tabId: 8,
      startingUrl: 'https://example.com/fail',
      settings: { maxPages: 1, concurrency: 1, crawlMode: false },
    });

    await waitFor(() => statuses.some((data) => data.done));
    assert.equal(
      includesPartial(statuses, {
        done: true,
        status: 'Scraping finished, but the download failed',
        debug: 'disk full',
      }),
      true
    );
    const revoked = messages.filter((message) => message.action === 'revoke-download-url');
    assert.equal(revoked.length, 1);
    assert.equal(revoked[0].url.startsWith('blob:'), true);
    assert.equal(
      messages.some((message) => message.action === 'discard-download'),
      false
    );
    assert.ok(chrome.offscreen.closeDocument.mock.callCount() >= 1);
  });

  test('keeps the offscreen document open until the last task finishes', async () => {
    let releaseSlow;
    const taskManager = new TaskManager();
    installBackground(chrome, {
      taskManager,
      scraper: {
        async scrape(task, url) {
          await ensureOffscreenDocument(chrome);
          if (url.endsWith('/slow')) {
            await new Promise((resolve) => {
              releaseSlow = resolve;
            });
          }
          task.addContent(url, { title: 'T', textContent: 'body' });
          return true;
        },
      },
    });
    const listener = lastCallArg(chrome.runtime.onMessage.addListener);
    const settings = { maxPages: 1, concurrency: 1, crawlMode: false };
    dispatch(listener, {
      action: 'start',
      tabId: 20,
      startingUrl: 'https://example.com/slow',
      settings,
    });
    dispatch(listener, {
      action: 'start',
      tabId: 21,
      startingUrl: 'https://example.com/fast',
      settings,
    });

    await waitFor(() => taskManager.getTask(21) === null);
    assert.notEqual(taskManager.getTask(20), null);
    assert.equal(chrome.offscreen.isOpen(), true);
    assert.equal(chrome.offscreen.closeDocument.mock.callCount(), 0);

    releaseSlow();
    await waitFor(() => taskManager.getTask(20) === null);
    await waitFor(() => !chrome.offscreen.isOpen());
    assert.equal(chrome.offscreen.createDocument.mock.callCount(), 1);
    assert.equal(chrome.offscreen.closeDocument.mock.callCount(), 1);
    assert.equal(downloads.length, 2);
  });

  test('removes the task when the download and offscreen cleanup both fail', async () => {
    chrome.runtime.sendMessage.mock.mockImplementation(async () => {
      throw new Error('offscreen unavailable');
    });
    chrome.offscreen.closeDocument.mock.mockImplementation(() => {
      throw new TypeError('closeDocument failed');
    });
    const taskManager = new TaskManager();
    const statuses = [];
    taskManager.sendStatus = (_taskId, data) => {
      statuses.push(data);
    };
    installBackground(chrome, {
      taskManager,
      scraper: {
        async scrape(task, url) {
          task.addContent(url, { title: 'T', textContent: '😀'.repeat(530_000) });
          return true;
        },
      },
    });
    const listener = lastCallArg(chrome.runtime.onMessage.addListener);
    const start = {
      action: 'start',
      tabId: 10,
      startingUrl: 'https://example.com/again',
      settings: { maxPages: 1, concurrency: 1, crawlMode: false },
    };
    dispatch(listener, start);

    await waitFor(() => taskManager.getTask(10) === null);
    assert.equal(
      includesPartial(statuses, {
        done: true,
        status: 'Scraping finished, but the download failed',
      }),
      true
    );
    assert.deepEqual(dispatch(listener, start), { success: true });
  });

  test('sends a large file in pieces that fit in one message', async () => {
    const body = `${'a'.repeat(9_000_000)}😀end`;
    const taskManager = new TaskManager();
    installBackground(chrome, {
      taskManager,
      scraper: {
        async scrape(task, url) {
          task.addContent(url, { title: 'Big', textContent: body });
          return true;
        },
      },
    });
    const listener = lastCallArg(chrome.runtime.onMessage.addListener);
    dispatch(listener, {
      action: 'start',
      tabId: 30,
      startingUrl: 'https://example.com/big',
      settings: { maxPages: 1, concurrency: 1, crawlMode: false },
    });

    await waitFor(() => taskManager.getTask(30) === null);
    const chunks = messages.filter((message) => message.action === 'append-download-chunk');
    assert.equal(chunks.length, 3);
    assert.equal(
      chunks.every((message) => message.chunk.length <= 4 * 1024 * 1024),
      true
    );
    assert.equal(downloads.length, 1);
    const text = await downloadedText();
    assert.ok(text.includes(body));
    assert.equal(dispatch(listener, { action: 'status', tabId: 30 }).hasMarkdown, false);
    assert.deepEqual(dispatch(listener, { action: 'get-last-markdown', tabId: 30 }), {
      success: false,
      error: 'No copyable output available',
    });
  });

  test('discards stored pieces when a piece is rejected', async () => {
    chrome.runtime.sendMessage.mock.mockImplementation(async (message) => {
      messages.push(message);
      if (message.action === 'append-download-chunk') {
        return { error: 'out of memory' };
      }
      return handleOffscreenMessage(message, { id: chrome.runtime.id }, chrome.runtime.id, urlApi);
    });
    const taskManager = new TaskManager();
    const statuses = [];
    taskManager.sendStatus = (_taskId, data) => {
      statuses.push(data);
    };
    installBackground(chrome, {
      taskManager,
      scraper: {
        async scrape(task, url) {
          task.addContent(url, { title: 'T', textContent: '😀'.repeat(530_000) });
          return true;
        },
      },
    });
    const listener = lastCallArg(chrome.runtime.onMessage.addListener);
    dispatch(listener, {
      action: 'start',
      tabId: 31,
      startingUrl: 'https://example.com/reject',
      settings: { maxPages: 1, concurrency: 1, crawlMode: false },
    });

    await waitFor(() => taskManager.getTask(31) === null);
    assert.equal(
      includesPartial(statuses, {
        done: true,
        status: 'Scraping finished, but the download failed',
        debug: 'out of memory',
      }),
      true
    );
    assert.equal(downloads.length, 0);
    assert.equal(
      messages.some((message) => message.action === 'discard-download'),
      true
    );
  });

  test('subscribes popup ports on connect and unsubscribes on disconnect', () => {
    const taskManager = new TaskManager();
    installBackground(chrome, {
      taskManager,
      scraper: { scrape: async () => false },
    });
    const onConnect = lastCallArg(chrome.runtime.onConnect.addListener);

    let onMessage;
    let onDisconnect;
    const posted = [];
    const port = {
      name: 'popup',
      sender: { id: chrome.runtime.id },
      postMessage: (data) => posted.push(data),
      onMessage: {
        addListener: (fn) => {
          onMessage = fn;
        },
      },
      onDisconnect: {
        addListener: (fn) => {
          onDisconnect = fn;
        },
      },
    };

    onConnect(port);
    onMessage({ action: 'subscribe', tabId: 42 });
    taskManager.sendStatus(42, { status: 'Scraping' });
    assert.equal(posted.length, 1);
    assert.equal(posted[0].status, 'Scraping');

    onDisconnect();
    taskManager.sendStatus(42, { status: 'After disconnect' });
    assert.equal(posted.length, 1);
    assert.equal(taskManager.subscribers.has(42), false);
  });

  test('catches unexpected scraper throws and continues to finish the task', async () => {
    const taskManager = new TaskManager();
    const statuses = [];
    const originalSend = taskManager.sendStatus.bind(taskManager);
    taskManager.sendStatus = (taskId, data) => {
      statuses.push(data);
      originalSend(taskId, data);
    };
    installBackground(chrome, {
      taskManager,
      scraper: {
        async scrape() {
          throw new Error('Unexpected scrape crash');
        },
      },
    });
    const listener = lastCallArg(chrome.runtime.onMessage.addListener);
    dispatch(listener, {
      action: 'start',
      tabId: 43,
      startingUrl: 'https://example.com/crash',
      settings: { maxPages: 1, concurrency: 1, crawlMode: false },
    });

    await waitFor(() => taskManager.getTask(43) === null);
    assert.equal(
      includesPartial(statuses, { status: 'Scraping error', debug: 'Unexpected scrape crash' }),
      true
    );
    assert.equal(includesPartial(statuses, { done: true, status: 'No pages saved' }), true);
  });

  test('rejects non-blob URLs returned by create-download-url', async () => {
    chrome.runtime.sendMessage.mock.mockImplementation(async (message) => {
      messages.push(message);
      if (message.action === 'create-download-url') {
        return { url: 'https://evil.example/file.md' };
      }
      return handleOffscreenMessage(message, { id: chrome.runtime.id }, chrome.runtime.id, urlApi);
    });
    const taskManager = new TaskManager();
    const statuses = [];
    taskManager.sendStatus = (_taskId, data) => {
      statuses.push(data);
    };
    installBackground(chrome, {
      taskManager,
      scraper: {
        async scrape(task, url) {
          task.addContent(url, { title: 'NonBlob', textContent: '😀'.repeat(530_000) });
          return true;
        },
      },
    });
    const listener = lastCallArg(chrome.runtime.onMessage.addListener);
    dispatch(listener, {
      action: 'start',
      tabId: 44,
      startingUrl: 'https://example.com/non-blob',
      settings: { maxPages: 1, concurrency: 1, crawlMode: false },
    });

    await waitFor(() => statuses.some((data) => data.done));
    assert.equal(
      includesPartial(statuses, {
        done: true,
        status: 'Scraping finished, but the download failed',
        debug: 'Download URL was not created',
      }),
      true
    );
    assert.equal(downloads.length, 0);
    assert.equal(
      messages.some((message) => message.action === 'discard-download'),
      true
    );
  });

  test('reports Task failed with done: true and failure summary if processTask rejects unexpectedly', async () => {
    chrome.tabs.get.mock.mockImplementation(async () => ({ url: 'https://example.com/fatal' }));
    const taskManager = new TaskManager();
    const statuses = [];
    const originalSend = taskManager.sendStatus.bind(taskManager);
    taskManager.sendStatus = (taskId, data) => {
      statuses.push(data);
      originalSend(taskId, data);
    };
    const originalRemove = taskManager.removeTask.bind(taskManager);
    taskManager.removeTask = (taskId) => {
      originalRemove(taskId);
      throw new Error('Fatal cleanup failure');
    };
    installBackground(chrome, {
      taskManager,
      scraper: { scrape: async () => false },
    });
    const listener = lastCallArg(chrome.runtime.onMessage.addListener);
    dispatch(listener, {
      action: 'start',
      tabId: 45,
      startingUrl: 'https://example.com/fatal',
      settings: { maxPages: 1, concurrency: 1, crawlMode: false },
    });

    await waitFor(() => statuses.some((data) => data.status === 'Task failed'));
    assert.equal(
      includesPartial(statuses, {
        done: true,
        status: 'Task failed',
        debug: 'Fatal cleanup failure',
        processed: 0,
        total: 0,
        failed: 0,
        skipped: 0,
        hasMarkdown: false,
      }),
      true
    );

    const statusReply = dispatch(listener, { action: 'status', tabId: 45 });
    assert.partialDeepStrictEqual(statusReply, {
      success: true,
      running: false,
      stopping: false,
      status: 'Task failed',
      processed: 0,
      total: 0,
      failed: 0,
      skipped: 0,
      hasMarkdown: false,
    });
    assert.ok(statusReply.logs.includes('Fatal cleanup failure'));
  });

  test('keeps port subscriptions across consecutive runs on the same tab', async () => {
    const taskManager = new TaskManager();
    let runCount = 0;
    installBackground(chrome, {
      taskManager,
      scraper: {
        async scrape(task, url) {
          runCount += 1;
          task.addContent(url, { title: `Run ${runCount}`, textContent: `body ${runCount}` });
          taskManager.sendStatus(task.taskId, {
            status: `Scraped run ${runCount}`,
            processed: 1,
            total: 1,
            failed: 0,
          });
          return true;
        },
      },
    });
    const listener = lastCallArg(chrome.runtime.onMessage.addListener);
    const onConnect = lastCallArg(chrome.runtime.onConnect.addListener);

    let onMessage;
    const posted = [];
    onConnect({
      name: 'popup',
      sender: { id: chrome.runtime.id },
      postMessage: (data) => posted.push(data),
      onMessage: {
        addListener: (fn) => {
          onMessage = fn;
        },
      },
      onDisconnect: { addListener: () => undefined },
    });
    onMessage({ action: 'subscribe', tabId: 46 });

    dispatch(listener, {
      action: 'start',
      tabId: 46,
      startingUrl: 'https://example.com/run1',
      settings: { maxPages: 1, concurrency: 1, crawlMode: false },
    });
    await waitFor(() => posted.some((data) => data.done));
    const run1Count = posted.length;

    dispatch(listener, {
      action: 'start',
      tabId: 46,
      startingUrl: 'https://example.com/run2',
      settings: { maxPages: 1, concurrency: 1, crawlMode: false },
    });
    await waitFor(() => posted.slice(run1Count).some((data) => data.done));

    const run2Messages = posted.slice(run1Count);
    assert.equal(includesPartial(run2Messages, { status: 'Scraped run 2', processed: 1 }), true);
    assert.equal(includesPartial(run2Messages, { done: true, processed: 1, total: 1 }), true);
  });

  test('registers listeners when the service worker loads', async () => {
    const workerChrome = createChromeMock();
    globalThis.chrome = workerChrome;
    await import('../src/background/index.js');
    assert.equal(workerChrome.runtime.onMessage.addListener.mock.callCount(), 1);
    assert.equal(workerChrome.runtime.onConnect.addListener.mock.callCount(), 1);
  });
});
