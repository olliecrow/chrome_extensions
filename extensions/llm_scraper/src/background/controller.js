import { TaskManager } from './taskManager.js';
import { PageScraper } from './scraper.js';
import { MarkdownBuilder } from './markdownBuilder.js';
import { CONFIG } from '../shared/config.js';
import { generateFilename, splitText } from '../shared/utils.js';
import { ensureOffscreenDocument, holdOffscreenDocument } from './offscreenDoc.js';

// Chrome rejects a message above 64 MiB. A JSON-escaped character takes
// at most 6 bytes, so 4 Mi characters per message stays below that.
const DOWNLOAD_CHUNK_CHARS = 4 * 1024 * 1024;

function isTrustedSender(sender, runtimeId) {
  return typeof runtimeId === 'string' && sender?.id === runtimeId && !sender.tab;
}

export function installBackground(chromeApi, services = {}) {
  const taskManager = services.taskManager ?? new TaskManager();
  const scraper = services.scraper ?? new PageScraper(taskManager, chromeApi);
  let downloadChain = Promise.resolve();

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

    while (!task.abort) {
      while (task.canSchedule() && active.size < task.settings.concurrency && !task.abort) {
        const nextUrl = task.getNextUrl();
        if (!nextUrl) {
          break;
        }

        const run = scraper
          .scrape(task, nextUrl)
          .catch((error) => {
            taskManager.sendStatus(task.taskId, {
              status: 'Scraping error',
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
    const failed = task.failures.size;
    const skipped = task.skippedCount;
    if (saved > 0) {
      const builder = new MarkdownBuilder();
      builder.addFromContentMap(task.contentMap);
      builder.addFailures(task.failures);
      const markdown = builder.build();
      const hasMarkdown = markdown.length > 0 && markdown.length <= CONFIG.LIMITS.MAX_COPY_CHARS;
      const result = await attemptDownload(task, markdown);
      if (result.ok) {
        const base = task.abort ? `Stopped. Saved ${saved} page(s).` : 'Scraping complete';
        const status = `${base} ${result.filename}`;
        taskManager.sendStatus(task.taskId, {
          done: true,
          status,
          processed: saved,
          total: saved,
          failed,
          skipped,
          hasMarkdown,
        });
        taskManager.recordSummary(
          task.taskId,
          { status, processed: saved, total: saved, failed, skipped, logs: task.logs },
          markdown
        );
      } else {
        const status = 'Scraping finished, but the download failed';
        taskManager.sendStatus(task.taskId, {
          done: true,
          status,
          debug: result.error,
          processed: saved,
          total: saved,
          failed,
          skipped,
          hasMarkdown,
        });
        taskManager.recordSummary(
          task.taskId,
          { status, processed: saved, total: saved, failed, skipped, logs: task.logs },
          markdown
        );
      }
    } else {
      const status = task.abort ? 'Stopped' : 'No pages saved';
      taskManager.sendStatus(task.taskId, {
        done: true,
        status,
        processed: 0,
        total: 0,
        failed,
        skipped,
        hasMarkdown: false,
      });
      taskManager.recordSummary(task.taskId, {
        status,
        processed: 0,
        total: 0,
        failed,
        skipped,
        logs: task.logs,
      });
    }
  }

  async function performDownload(task, content) {
    let filename = generateFilename(task.startingDomain);
    const id = crypto.randomUUID();
    let downloadUrl = null;
    try {
      await ensureOffscreenDocument(chromeApi);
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
      downloadUrl = response.url;

      try {
        await chromeApi.downloads.download({ url: downloadUrl, filename, saveAs: false });
      } catch (error) {
        if (!/filename/i.test(error?.message || '')) {
          throw error;
        }
        filename = 'scraped-pages.md';
        await chromeApi.downloads.download({ url: downloadUrl, filename, saveAs: false });
      }
      taskManager.sendStatus(task.taskId, {
        debug: `Download started: ${filename}`,
      });
      return { ok: true, filename };
    } catch (error) {
      if (!downloadUrl) {
        await chromeApi.runtime
          .sendMessage({ action: 'discard-download', id })
          .catch(() => undefined);
      }
      return { ok: false, error: error?.message || 'Download failed' };
    } finally {
      if (downloadUrl) {
        await chromeApi.runtime
          .sendMessage({ action: 'revoke-download-url', url: downloadUrl })
          .catch(() => undefined);
      }
    }
  }

  function attemptDownload(task, content) {
    const run = downloadChain.then(() => performDownload(task, content));
    downloadChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  chromeApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!isTrustedSender(sender, chromeApi.runtime.id)) {
      sendResponse({ success: false, error: 'Rejected sender' });
      return false;
    }

    if (!message || typeof message !== 'object') {
      sendResponse({ success: false, error: 'Invalid message payload' });
      return false;
    }

    if (message.action === 'start') {
      const { tabId, startingUrl, settings } = message;
      if (typeof tabId !== 'number' || !startingUrl) {
        sendResponse({ success: false, error: 'Missing task parameters' });
        return false;
      }

      try {
        const task = taskManager.createTask(tabId, startingUrl, settings ?? {});
        taskManager.sendStatus(tabId, { status: 'Starting scraping task...' });
        processTask(task).catch((error) => {
          const processed = task.contentMap.size;
          const failed = task.failures.size;
          const skipped = task.skippedCount;
          taskManager.recordSummary(
            tabId,
            {
              status: 'Task failed',
              processed,
              total: processed,
              failed,
              skipped,
              logs: [...task.logs, error.message],
            },
            null
          );
          taskManager.sendStatus(tabId, {
            done: true,
            status: 'Task failed',
            debug: error.message,
            processed,
            total: processed,
            failed,
            skipped,
            hasMarkdown: false,
          });
        });
        sendResponse({ success: true });
      } catch (error) {
        sendResponse({ success: false, error: error.message });
      }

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
        const summary = tabId !== null ? taskManager.getSummary(tabId) : null;
        if (summary) {
          sendResponse({
            success: true,
            running: false,
            stopping: false,
            status: summary.status,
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
        typeof message.tabId === 'number' ? taskManager.getLastMarkdown(message.tabId) : null;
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

  chromeApi.tabs?.onRemoved?.addListener((tabId) => {
    taskManager.clearTabHistory(tabId);
  });

  return { taskManager, scraper, processTask };
}
