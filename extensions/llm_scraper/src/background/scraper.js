import { CONFIG } from '../shared/config.js';
import {
  delay,
  isValidUrl,
  hasExcludedExtension,
  isSameSite,
  normalizeUrl,
} from '../shared/utils.js';
import { extractPageContent } from '../shared/extractor.js';
import { ensureOffscreenDocument } from './offscreenDoc.js';

const STATIC_TEXT_LIMIT = 2_000_000;
const STATIC_TEXT_MINIMUM = 100;
const PAGE_CONTENT_TYPE = /^\s*(text\/html|application\/xhtml\+xml|text\/plain)\s*(;|$)/i;
const PLAIN_TEXT_CONTENT_TYPE = /^\s*text\/plain\s*(;|$)/i;
const STATIC_ACCEPT_HEADER = 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1';

async function cancelBody(response) {
  try {
    await response?.body?.cancel?.();
  } catch {
    // Ignore errors when a body stream is already closed or locked.
  }
}

export class PageScraper {
  constructor(taskManager, chromeApi = globalThis.chrome) {
    this.taskManager = taskManager;
    this.chrome = chromeApi;
  }

  reserveStart(task) {
    const now = Date.now();
    const startAt = Math.max(now, task.nextStart ?? 0);
    task.nextStart = startAt + task.settings.delay;
    return startAt;
  }

  async scrape(task, url) {
    if (!task || task.abort) {
      return false;
    }

    if (!isValidUrl(url)) {
      task.recordSkip();
      this.taskManager.sendStatus(task.taskId, {
        status: 'Skipping invalid URL',
        failed: task.failures.size,
        skipped: task.skippedCount,
        debug: `Invalid URL: ${url}`,
      });
      return false;
    }

    if (hasExcludedExtension(url, CONFIG.EXCLUDED_EXTENSIONS)) {
      task.recordSkip();
      this.taskManager.sendStatus(task.taskId, {
        status: 'Skipping non-HTML resource',
        failed: task.failures.size,
        skipped: task.skippedCount,
        debug: `Ignored by extension filter: ${url}`,
      });
      return false;
    }

    const now = Date.now();
    const startAt = this.reserveStart(task);
    let tab = null;
    task.inProgress += 1;

    try {
      if (startAt > now) {
        await delay(startAt - now, task.signal);
      }
      if (task.abort) {
        return false;
      }

      const depth = task.getDepth(url);
      const { crawlMode, maxDepth } = task.settings;
      const collectLinks = crawlMode && (!maxDepth || depth < maxDepth);
      let fetched =
        url === task.startingUrl ? await this.readStartingTab(task, collectLinks) : null;
      // A hash route needs a rendered tab. Fetch only returns the app shell.
      if (fetched === null && !task.abort && !new URL(url).hash) {
        fetched = await this.fetchStaticPage(task, url, collectLinks);
      }
      if (fetched === false) {
        return false;
      }

      const staticFallback = fetched?.isShortStatic ? fetched : null;
      let content = staticFallback ? null : fetched;
      if (!content) {
        try {
          if (task.abort) {
            return false;
          }
          tab = await this.chrome.tabs.create({ url, active: false });
          if (!tab || typeof tab.id !== 'number') {
            throw new Error('Failed to create background tab');
          }

          await this.waitForTabLoad(tab.id, task.signal);
          if (task.abort) {
            return false;
          }

          // A redirect can land on another site. Chrome hides tab.url for a
          // site without access, so a missing URL also counts as off the site.
          const loaded = await this.chrome.tabs.get(tab.id);
          if (this.leftSite(task, url, loaded?.url)) {
            return false;
          }

          if (new URL(url).hash) {
            await delay(600, task.signal);
            if (task.abort) {
              return false;
            }
            const settled = await this.chrome.tabs.get(tab.id);
            if (this.leftSite(task, url, settled?.url)) {
              return false;
            }
          }
          await this.injectReadability(task, tab.id);
          content = await this.extractContent(tab.id, collectLinks);
          if (content && this.leftSite(task, url, content.url)) {
            return false;
          }
        } catch (tabError) {
          if (task.abort || !staticFallback) {
            throw tabError;
          }
          this.taskManager.sendStatus(task.taskId, {
            debug: `Tab scrape failed for ${url}, using short static content: ${tabError.message}`,
          });
          content = staticFallback;
        }

        if (
          !task.abort &&
          (!content || !content.content || content.content.trim().length === 0) &&
          staticFallback
        ) {
          content = staticFallback;
        }
      }

      if (task.abort) {
        return false;
      }

      if (!content || !content.content || content.content.trim().length === 0) {
        throw new Error('Content extraction returned empty result');
      }

      task.addContent(content.url || url, {
        title: content.title,
        textContent: content.content,
      });

      if (collectLinks) {
        this.enqueueDiscoveredLinks(task, content.links, depth + 1);
      }

      const saved = task.contentMap.size;
      this.taskManager.sendStatus(task.taskId, {
        status: `Scraped ${saved} page(s)`,
        processed: saved,
        total: task.estimatedTotal(1),
        failed: task.failures.size,
        skipped: task.skippedCount,
        debug: `Captured ${url}`,
      });

      return true;
    } catch (error) {
      if (!task.abort) {
        task.recordFailure(url, error?.message || 'Unknown error');
      }
      this.taskManager.sendStatus(task.taskId, {
        status: 'Page scraping failed',
        tone: 'error',
        processed: task.contentMap.size,
        total: task.estimatedTotal(1),
        failed: task.failures.size,
        skipped: task.skippedCount,
        debug: `Failed to scrape ${url}: ${error.message}`,
      });
      return false;
    } finally {
      task.inProgress = Math.max(0, task.inProgress - 1);
      task.attempts += 1;

      if (tab?.id !== undefined) {
        await this.chrome.tabs.remove(tab.id).catch(() => undefined);
      }
    }
  }

  async readStartingTab(task, collectLinks) {
    try {
      const tab = await this.chrome.tabs.get(task.taskId);
      if (task.abort || tab?.status !== 'complete' || normalizeUrl(tab.url) !== task.startingUrl) {
        return null;
      }
      await this.injectReadability(task, task.taskId);
      const result = await this.extractContent(task.taskId, collectLinks);
      if (result && this.leftSite(task, task.startingUrl, result.url)) {
        return false;
      }
      // Navigation can race injection. Never save another page as the starting page.
      return normalizeUrl(result?.url) === task.startingUrl && result?.content?.trim()
        ? result
        : null;
    } catch {
      return null;
    }
  }

  leftSite(task, url, landedUrl) {
    if (isSameSite(task.startingUrl, landedUrl || '')) {
      return false;
    }
    task.recordSkip();
    this.taskManager.sendStatus(task.taskId, {
      status: 'Skipping redirect off this site',
      failed: task.failures.size,
      skipped: task.skippedCount,
      debug: `Redirect left the site: ${normalizeUrl(url)} -> ${normalizeUrl(landedUrl) || 'a site without access'}`,
    });
    return true;
  }

  enqueueDiscoveredLinks(task, links, depth = 1) {
    if (!task || !task.settings.crawlMode || !Array.isArray(links)) {
      return;
    }

    let added = 0;

    for (const link of links) {
      if (typeof link !== 'string' || !isValidUrl(link)) {
        continue;
      }

      if (hasExcludedExtension(link, CONFIG.EXCLUDED_EXTENSIONS)) {
        continue;
      }

      if (!isSameSite(task.startingUrl, link)) {
        continue;
      }

      if (task.addToQueue(link, depth)) {
        added += 1;
      }
    }

    if (task.overflow.length > 0 && !task.overflowNotified) {
      task.overflowNotified = true;
      this.taskManager.sendStatus(task.taskId, {
        debug: 'Queue cap reached; buffering extra URLs in overflow',
      });
    }

    if (added > 0) {
      this.taskManager.sendStatus(task.taskId, {
        debug: `Queued ${added} additional page(s)`,
      });
    }
  }

  waitForTabLoad(tabId, signal) {
    return new Promise((resolve, reject) => {
      let completed = false;

      // Stop ends the wait. The caller checks task.abort next.
      const handleAbort = () => {
        if (!completed) {
          completed = true;
          cleanup();
          resolve();
        }
      };

      const timer = setTimeout(() => {
        if (!completed) {
          completed = true;
          cleanup();
          reject(new Error('Tab load timeout'));
        }
      }, CONFIG.TIMEOUTS.TAB_LOAD);

      const handleUpdate = (updatedId, info) => {
        if (updatedId === tabId && info.status === 'complete' && !completed) {
          completed = true;
          cleanup();
          resolve();
        }
      };

      const handleRemove = (removedId) => {
        if (removedId === tabId && !completed) {
          completed = true;
          cleanup();
          reject(new Error('Tab was closed before loading completed'));
        }
      };

      const cleanup = () => {
        clearTimeout(timer);
        this.chrome.tabs.onUpdated.removeListener(handleUpdate);
        this.chrome.tabs.onRemoved?.removeListener(handleRemove);
        signal?.removeEventListener('abort', handleAbort);
      };

      if (signal?.aborted) {
        handleAbort();
        return;
      }
      signal?.addEventListener('abort', handleAbort, { once: true });
      this.chrome.tabs.onUpdated.addListener(handleUpdate);
      this.chrome.tabs.onRemoved?.addListener(handleRemove);

      this.chrome.tabs.get(tabId, (tab) => {
        if (!completed && this.chrome.runtime.lastError) {
          completed = true;
          cleanup();
          reject(new Error(this.chrome.runtime.lastError.message || 'Tab is no longer available'));
          return;
        }
        if (!completed && tab?.status === 'complete') {
          completed = true;
          cleanup();
          resolve();
        }
      });
    });
  }

  // Returns parsed content, null to fall back to a tab, or false to skip the URL.
  async fetchStaticPage(task, url, collectLinks) {
    // One signal covers the headers and the body. Stop or the deadline aborts both.
    const signal = AbortSignal.any([
      task.signal,
      AbortSignal.timeout(CONFIG.TIMEOUTS.STATIC_FETCH),
    ]);
    let response;
    let html;
    try {
      response = await fetch(url, {
        credentials: 'include',
        redirect: 'follow',
        cache: 'default',
        headers: { Accept: STATIC_ACCEPT_HEADER },
        signal,
      });

      if (this.leftSite(task, url, response.url)) {
        await cancelBody(response);
        return false;
      }

      if (typeof response.status === 'number' && response.status >= 400) {
        await cancelBody(response);
        if (response.status === 403 || response.status === 406) {
          this.taskManager.sendStatus(task.taskId, {
            debug: `Static fetch returned HTTP ${response.status} for ${url}, opening a tab`,
          });
          return null;
        }
        task.recordFailure(url, `HTTP ${response.status}`);
        this.taskManager.sendStatus(task.taskId, {
          status: `Skipping HTTP ${response.status} page`,
          failed: task.failures.size,
          skipped: task.skippedCount,
          debug: `HTTP ${response.status} for ${url}`,
        });
        return false;
      }

      const contentType = response.headers?.get?.('content-type') || '';
      if (!contentType.trim()) {
        await cancelBody(response);
        return null;
      }
      if (!PAGE_CONTENT_TYPE.test(contentType)) {
        await cancelBody(response);
        task.recordSkip();
        this.taskManager.sendStatus(task.taskId, {
          status: 'Skipping non-HTML resource',
          failed: task.failures.size,
          skipped: task.skippedCount,
          debug: `Ignored by content type: ${url}`,
        });
        return false;
      }

      const isPlainText = PLAIN_TEXT_CONTENT_TYPE.test(contentType);
      const charset = /;\s*charset\s*=\s*["']?([^\s;"']+)/i.exec(contentType)?.[1];
      const decoded = await readCappedText(response, STATIC_TEXT_LIMIT, charset);
      html = decoded.text;
      if (isPlainText) {
        const trimmed = html.replace(/\r\n?/g, '\n').trim();
        if (!trimmed) {
          task.recordSkip();
          return false;
        }
        const finalUrl = normalizeUrl(response.url || url);
        return { url: finalUrl, title: finalUrl, content: trimmed, links: [] };
      }
      // No transport charset: compare the meta label with the encoding that
      // actually read the body (UTF-8, or a byte-order mark). An invalid
      // label, or a different one, needs Chrome's HTML encoding rules.
      // A transport charset already won, so a disagreeing meta does not.
      if (!charset && metaCharsetNeedsTab(html, decoded.encoding)) {
        return null;
      }
    } catch (error) {
      if (task.abort) {
        return false;
      }
      // Chrome also reports a blocked cross-origin redirect as a generic fetch TypeError.
      // Without headers we cannot verify the destination. Never retry it as a navigation.
      if (!response && (error instanceof TypeError || /redirect|cors/i.test(error.message))) {
        throw new Error('Fetch rejected before the destination could be verified', {
          cause: error,
        });
      }
      this.taskManager.sendStatus(task.taskId, {
        debug: `Static fetch failed, opening a tab: ${error.message}`,
      });
      return null;
    }

    let parsed;
    try {
      task.offscreenReady ??= ensureOffscreenDocument(this.chrome);
      await task.offscreenReady;
      parsed = await this.chrome.runtime.sendMessage({
        action: 'parse-html',
        collectLinks,
        html,
        url: response.url,
      });
    } catch (error) {
      task.offscreenReady = null;
      this.taskManager.sendStatus(task.taskId, {
        debug: `Static parse failed, opening a tab: ${error.message}`,
      });
      return null;
    }
    if (!parsed || parsed.error || typeof parsed.content !== 'string') {
      return null;
    }
    const trimmedLength = parsed.content.trim().length;
    if (trimmedLength >= STATIC_TEXT_MINIMUM) {
      return { ...parsed, url: response.url || url };
    }
    if (trimmedLength > 0) {
      return { ...parsed, url: response.url || url, isShortStatic: true };
    }
    return null;
  }

  async injectReadability(task, tabId) {
    try {
      await this.chrome.scripting.executeScript({
        target: { tabId },
        files: ['src/lib/readability.js'],
      });
    } catch {
      this.taskManager.sendStatus(task.taskId, {
        debug: 'Readability was not injected',
      });
    }
  }

  async extractContent(tabId, collectLinks) {
    const [result] = await this.chrome.scripting.executeScript({
      target: { tabId },
      func: extractPageContent,
      args: [null, null, collectLinks],
    });

    return result?.result ?? null;
  }
}

// First encoding declaration in document order. Null when the page
// names none. A charset attribute wins over http-equiv on the same tag.
function firstMetaCharsetLabel(html) {
  const head = html.slice(0, 16384).replace(/<!--[\s\S]*?-->/g, '');
  for (const tag of head.matchAll(/<meta\b([^>]*)>/gi)) {
    const attrs = metaAttributes(tag[1]);
    if (attrs.has('charset')) {
      return attrs.get('charset');
    }
    const equiv = (attrs.get('http-equiv') || '').trim().toLowerCase();
    if (equiv === 'content-type') {
      const found = /charset\s*=\s*["']?\s*([^\s;"']*)/i.exec(attrs.get('content') || '');
      if (found) {
        return found[1];
      }
    }
  }
  return null;
}

function metaAttributes(source) {
  const attrs = new Map();
  const re = /([^\s"'>=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gi;
  for (const found of source.matchAll(re)) {
    const name = found[1].toLowerCase();
    if (!attrs.has(name)) {
      attrs.set(name, found[2] ?? found[3] ?? found[4] ?? '');
    }
  }
  return attrs;
}

function metaCharsetNeedsTab(html, usedEncoding) {
  const label = firstMetaCharsetLabel(html);
  if (label === null) {
    return false;
  }
  try {
    return new TextDecoder(label).encoding !== usedEncoding;
  } catch {
    return true;
  }
}

async function readCappedText(response, limit, charset) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = typeof response.text === 'function' ? await response.text() : '';
    return { text: String(text).slice(0, limit), encoding: 'utf-8' };
  }

  let text = '';
  let encoding = 'utf-8';
  try {
    // A BOM outranks the header, as in a browser. The decoder is created
    // inside this try so an unknown label still cancels the locked body.
    let lead = new Uint8Array(0);
    let decoder = null;
    while (text.length < limit) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      const chunk = value ?? new Uint8Array(0);
      if (!decoder) {
        lead = concatBytes(lead, chunk);
        if (leadNeedsMore(lead)) {
          continue;
        }
        decoder = decoderForLead(lead, charset);
        encoding = decoder.encoding;
        text += decoder.decode(lead, { stream: true });
        continue;
      }
      text += decoder.decode(chunk, { stream: true });
    }
    if (!decoder) {
      decoder = decoderForLead(lead, charset);
      encoding = decoder.encoding;
      if (lead.length > 0) {
        text += decoder.decode(lead, { stream: true });
      }
    }
    text += decoder.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return { text: text.slice(0, limit), encoding };
}

function decoderForLead(lead, charset) {
  return new TextDecoder(bomEncoding(lead) || charset || 'utf-8');
}

function concatBytes(left, right) {
  if (left.length === 0) {
    return right;
  }
  const merged = new Uint8Array(left.length + right.length);
  merged.set(left, 0);
  merged.set(right, left.length);
  return merged;
}

function bomEncoding(lead) {
  if (lead.length >= 3 && lead[0] === 0xef && lead[1] === 0xbb && lead[2] === 0xbf) {
    return 'utf-8';
  }
  if (lead.length >= 2 && lead[0] === 0xff && lead[1] === 0xfe) {
    return 'utf-16le';
  }
  if (lead.length >= 2 && lead[0] === 0xfe && lead[1] === 0xff) {
    return 'utf-16be';
  }
  return null;
}

// Wait until the leading bytes can prove or rule out a BOM.
function leadNeedsMore(lead) {
  if (lead.length === 0) {
    return true;
  }
  if (lead.length >= 3) {
    return false;
  }
  if (lead[0] === 0xef) {
    return lead.length < 2 || lead[1] === 0xbb;
  }
  if (lead[0] === 0xff || lead[0] === 0xfe) {
    return lead.length < 2;
  }
  return false;
}
