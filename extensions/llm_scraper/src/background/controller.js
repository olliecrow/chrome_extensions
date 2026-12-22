import { TaskManager } from './taskManager.js';
import { PageScraper } from './scraper.js';
import { MarkdownBuilder } from './markdownBuilder.js';
import { generateFilename, isValidUrl, siteOrigins, splitText } from '../shared/utils.js';
import { ensureOffscreenDocument, holdOffscreenDocument } from './offscreenDoc.js';

// Chrome rejects a message above 64 MiB. A JSON-escaped character takes
// at most 6 bytes, so 4 Mi characters per message stays below that.
const DOWNLOAD_CHUNK_CHARS = 4 * 1024 * 1024;

const ARMED_CRAWL_TTL_MS = 25_000;
const DATA_URL_LIMIT = 2 * 1024 * 1024;

function smallDownloadUrl(content) {
  if (content.length > DATA_URL_LIMIT) {
    return null;
  }
  const bytes = new TextEncoder().encode(content);
  if (bytes.length > DATA_URL_LIMIT) {
    return null;
  }
  // Older Chrome versions need btoa. Bound the number of function arguments.
  const prefix = 'data:text/markdown;charset=utf-8;base64,';
  if (bytes.toBase64) {
    return prefix + bytes.toBase64();
  }
  const parts = [];
  for (let i = 0; i < bytes.length; i += 32768) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 32768)));
  }
  return prefix + btoa(parts.join(''));
}

function waitForDownload(downloads, id) {
  return new Promise((resolve, reject) => {
    const done = (state) => {
      clearTimeout(timer);
      downloads.onChanged.removeListener(onChanged);
      if (state === 'interrupted') {
        reject(new Error('Download interrupted'));
      } else {
        resolve();
      }
    };
    const onChanged = (change) => {
      const state = change.state?.current;
      if (change.id === id && (state === 'complete' || state === 'interrupted')) {
        done(state);
      }
    };
    const timer = setTimeout(done, 25_000);
    downloads.onChanged.addListener(onChanged);
    // A local download can finish before Chrome returns its ID.
    downloads
      .search({ id })
      .then(([item]) => {
        if (item) {
          onChanged({ id, state: { current: item.state } });
        }
      })
      .catch(() => undefined);
  });
}

function isTrustedSender(sender, runtimeId) {
  return typeof runtimeId === 'string' && sender?.id === runtimeId && !sender.tab;
}

export function installBackground(chromeApi, services = {}) {
  const taskManager = services.taskManager ?? new TaskManager();
  const scraper = services.scraper ?? new PageScraper(taskManager, chromeApi);

  const armedCrawls = new Map();
  // A quick crawl can finish before an open popup receives its permission callback.
  const autoStarted = new Set();

  function clearCrawlRequest(tabId) {
    clearTimeout(armedCrawls.get(tabId)?.timer);
    armedCrawls.delete(tabId);
    autoStarted.delete(tabId);
  }

  function processTask(task) {
    return holdOffscreenDocument(chromeApi, async () => {
      try {
        await crawl(task);
      } finally {
        await finishTask(task);
      }
    });
  }

  async function crawl(task) {
    const active = new Set();
    let activeDepth;

    while (!task.abort) {
      while (task.canSchedule() && active.size < task.settings.concurrency && !task.abort) {
        const nextUrl = task.getNextUrl(active.size ? activeDepth : undefined);
        if (!nextUrl) {
          break;
        }

        activeDepth = task.depths.get(nextUrl);
        const run = scraper
          .scrape(task, nextUrl)
          .catch((error) => {
            taskManager.sendStatus(task.taskId, {
              status: 'Scraping error',
              tone: 'error',
              debug: error.message,
            });
            return false;
          })
          .finally(() => {
            active.delete(run);
          });

        active.add(run);
      }

      if (active.size === 0) {
        break;
      }

      await Promise.race(active);
    }

    await Promise.allSettled(active);
  }

  async function finishTask(task) {
    try {
      await saveResults(task);
    } finally {
      taskManager.removeTask(task.taskId);
    }
  }

  async function saveResults(task) {
    const saved = task.contentMap.size;
    let markdown = null;
    let status = task.abort ? 'Stopped' : 'No pages saved';
    let tone = task.abort ? 'info' : 'error';
    let debug;
    if (saved > 0) {
      const builder = new MarkdownBuilder();
      builder.addFromContentMap(task.contentMap);
      builder.addFailures(task.failures);
      markdown = builder.build();
      const result = await performDownload(task, markdown);
      if (result.ok) {
        const base = task.abort ? `Stopped. Saved ${saved} page(s).` : 'Scraping complete';
        status = `${base} ${result.filename}`;
        tone = task.abort ? 'info' : 'success';
      } else {
        status = 'Scraping finished, but the download failed';
        tone = 'error';
        debug = result.error;
      }
    }
    const summary = {
      status,
      tone,
      processed: saved,
      total: saved,
      failed: task.failures.size,
      skipped: task.skippedCount,
    };
    const hasMarkdown = await taskManager.recordSummary(
      task,
      { ...summary, logs: debug ? [...task.logs, debug] : task.logs },
      markdown,
      chromeApi.tabs
    );
    taskManager.sendStatus(task.taskId, { ...summary, done: true, hasMarkdown, debug });
  }

  async function createBlobUrl(task, content) {
    const id = crypto.randomUUID();
    try {
      await (task.offscreenReady ?? ensureOffscreenDocument(chromeApi));
      for (const chunk of splitText(content, DOWNLOAD_CHUNK_CHARS)) {
        const stored = await chromeApi.runtime.sendMessage({
          action: 'append-download-chunk',
          id,
          chunk,
        });
        if (!stored?.ok) {
          throw new Error(stored?.error || 'Download data was not stored');
        }
      }
      const response = await chromeApi.runtime.sendMessage({
        action: 'create-download-url',
        id,
        mime: 'text/markdown',
      });
      if (!response?.url || !String(response.url).startsWith('blob:')) {
        throw new Error(response?.error || 'Download URL was not created');
      }
      return response.url;
    } catch (error) {
      await chromeApi.runtime
        .sendMessage({ action: 'discard-download', id })
        .catch(() => undefined);
      throw error;
    }
  }

  async function performDownload(task, content) {
    let filename = generateFilename(task.startingDomain);
    let blobUrl;
    try {
      const direct = smallDownloadUrl(content);
      if (!direct) {
        blobUrl = await createBlobUrl(task, content);
      }
      const url = direct || blobUrl;
      let id;
      try {
        id = await chromeApi.downloads.download({ url, filename, saveAs: false });
      } catch (error) {
        if (!/filename/i.test(error?.message || '')) {
          throw error;
        }
        filename = 'scraped-pages.md';
        id = await chromeApi.downloads.download({ url, filename, saveAs: false });
      }
      taskManager.sendStatus(task.taskId, {
        debug: `Download started: ${filename}`,
      });
      if (blobUrl) {
        await waitForDownload(chromeApi.downloads, id);
      }
      return { ok: true, filename };
    } catch (error) {
      return { ok: false, error: error?.message || 'Download failed' };
    } finally {
      if (blobUrl) {
        await chromeApi.runtime
          .sendMessage({ action: 'revoke-download-url', url: blobUrl })
          .catch(() => undefined);
      }
    }
  }

  function startTask(tabId, startingUrl, settings) {
    try {
      const task = taskManager.createTask(tabId, startingUrl, settings ?? {});
      taskManager.sendStatus(tabId, { status: 'Starting scraping task...' });
      processTask(task).catch(async (error) => {
        const processed = task.contentMap.size;
        const failed = task.failures.size;
        const skipped = task.skippedCount;
        await taskManager.recordSummary(
          task,
          {
            status: 'Task failed',
            tone: 'error',
            processed,
            total: processed,
            failed,
            skipped,
            logs: [...task.logs, error.message],
          },
          null,
          chromeApi.tabs
        );
        taskManager.sendStatus(tabId, {
          done: true,
          status: 'Task failed',
          tone: 'error',
          debug: error.message,
          processed,
          total: processed,
          failed,
          skipped,
          hasMarkdown: false,
        });
      });
      return { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  async function startArmedCrawl(tabId, request, added) {
    const { url, settings, origins, armedAt } = request;
    // Chrome reports only new origins if the site already had partial access.
    if (
      !origins.every((origin) => added.includes(origin)) &&
      !(await chromeApi.permissions.contains({ origins }).catch(() => false))
    ) {
      return;
    }
    const tab = await chromeApi.tabs.get(tabId).catch(() => null);
    // Start, cancellation, navigation or another grant can win during the lookup.
    if (armedCrawls.get(tabId) !== request) {
      return;
    }
    clearCrawlRequest(tabId);
    if (
      Date.now() - armedAt >= ARMED_CRAWL_TTL_MS ||
      tab?.url !== url ||
      taskManager.getTask(tabId)
    ) {
      return;
    }
    if (startTask(tabId, url, settings).success) {
      autoStarted.add(tabId);
    }
  }

  chromeApi.permissions?.onAdded?.addListener(({ origins = [] }) => {
    for (const [tabId, request] of armedCrawls) {
      if (Date.now() - request.armedAt >= ARMED_CRAWL_TTL_MS) {
        clearCrawlRequest(tabId);
      } else if (request.origins.some((origin) => origins.includes(origin))) {
        void startArmedCrawl(tabId, request, origins);
      }
    }
  });

  chromeApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!isTrustedSender(sender, chromeApi.runtime.id)) {
      sendResponse({ success: false, error: 'Rejected sender' });
      return false;
    }

    if (!message || typeof message !== 'object') {
      sendResponse({ success: false, error: 'Invalid message payload' });
      return false;
    }

    if (message.action === 'arm-crawl') {
      const { tabId, url, settings, origins } = message;
      const allowed = isValidUrl(url) ? siteOrigins(url) : [];
      if (
        !Number.isInteger(tabId) ||
        settings?.crawlMode !== true ||
        !Array.isArray(origins) ||
        !origins.length ||
        !origins.every((origin) => allowed.includes(origin))
      ) {
        sendResponse({ success: false, error: 'Invalid crawl request' });
        return false;
      }
      clearCrawlRequest(tabId);
      const timer = setTimeout(() => clearCrawlRequest(tabId), ARMED_CRAWL_TTL_MS);
      timer.unref?.();
      armedCrawls.set(tabId, { url, settings, origins, armedAt: Date.now(), timer });
      sendResponse({ success: true });
      return false;
    }

    if (message.action === 'cancel-armed-crawl') {
      clearCrawlRequest(message.tabId);
      sendResponse({ success: true });
      return false;
    }

    if (message.action === 'start') {
      const { tabId, startingUrl, settings } = message;
      if (typeof tabId !== 'number' || !startingUrl) {
        sendResponse({ success: false, error: 'Missing task parameters' });
        return false;
      }

      const alreadyStarted = settings?.crawlMode && autoStarted.has(tabId);
      clearCrawlRequest(tabId);
      sendResponse(
        alreadyStarted
          ? { success: true, alreadyStarted: true }
          : startTask(tabId, startingUrl, settings)
      );
      return false;
    }

    if (message.action === 'stop') {
      const task = taskManager.getTask(message.tabId);
      if (task) {
        task.stop();
        taskManager.sendStatus(task.taskId, { status: 'Stopping task...' });
        sendResponse({ success: true });
      } else {
        sendResponse({ success: false, error: 'No active task' });
      }
      return false;
    }

    if (
      message.action === 'append-download-chunk' ||
      message.action === 'discard-download' ||
      message.action === 'create-download-url' ||
      message.action === 'revoke-download-url' ||
      message.action === 'parse-html'
    ) {
      return false;
    }

    if (message.action === 'status') {
      const tabId = typeof message.tabId === 'number' ? message.tabId : null;
      const task = tabId !== null ? taskManager.getTask(tabId) : null;
      if (task) {
        const saved = task.contentMap.size;
        sendResponse({
          success: true,
          running: true,
          stopping: Boolean(task.abort),
          tone: task.lastTone ?? 'info',
          status: task.abort
            ? 'Stopping task...'
            : task.lastStatus || (saved > 0 ? `Scraped ${saved} page(s)` : 'Scraping'),
          processed: saved,
          total: task.estimatedTotal(),
          failed: task.failures.size,
          skipped: task.skippedCount,
          logs: [...task.logs],
          hasMarkdown: false,
        });
      } else {
        const summary = tabId !== null ? taskManager.getSummary(tabId, message.url) : null;
        if (summary) {
          sendResponse({
            success: true,
            running: false,
            stopping: false,
            status: summary.status,
            tone: summary.tone,
            processed: summary.processed,
            total: summary.total,
            failed: summary.failed,
            skipped: summary.skipped,
            logs: [...summary.logs],
            hasMarkdown: summary.hasMarkdown,
          });
        } else {
          sendResponse({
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
        }
      }
      return false;
    }

    if (message.action === 'get-last-markdown') {
      const markdown =
        typeof message.tabId === 'number'
          ? taskManager.getLastMarkdown(message.tabId, message.url)
          : null;
      if (markdown) {
        sendResponse({ success: true, markdown });
      } else {
        sendResponse({ success: false, error: 'No copyable output available' });
      }
      return false;
    }

    if (message.action === 'ping') {
      sendResponse({ success: true });
      return false;
    }

    sendResponse({ success: false, error: 'Unknown action' });
    return false;
  });

  chromeApi.runtime.onConnect.addListener((port) => {
    if (!isTrustedSender(port.sender, chromeApi.runtime.id) || port.name !== 'popup') {
      return;
    }

    port.onMessage.addListener((msg) => {
      if (msg?.action === 'subscribe' && typeof msg.tabId === 'number') {
        taskManager.subscribe(msg.tabId, port);
      }
    });

    port.onDisconnect.addListener(() => {
      taskManager.unsubscribe(port);
    });
  });

  chromeApi.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.url !== undefined) {
      clearCrawlRequest(tabId);
      taskManager.clearTabHistory(tabId);
    }
  });

  chromeApi.tabs?.onRemoved?.addListener((tabId) => {
    clearCrawlRequest(tabId);
    taskManager.clearTabHistory(tabId);
  });

  return { taskManager, scraper, processTask };
}
