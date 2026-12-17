import { normalizeUrl, extractDomain, isValidUrl } from '../shared/utils.js';
import { CONFIG } from '../shared/config.js';

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

export class TaskState {
  constructor(taskId, startingUrl, settings = {}) {
    this.taskId = taskId;
    this.startingUrl = normalizeUrl(startingUrl);
    if (!isValidUrl(this.startingUrl)) {
      throw new Error('Starting URL must use HTTP or HTTPS');
    }

    this.startingDomain = extractDomain(this.startingUrl);

    const requestedPages = Math.trunc(Number(settings.maxPages ?? CONFIG.DEFAULTS.MAX_PAGES));
    const requestedConcurrency = Math.trunc(
      Number(settings.concurrency ?? CONFIG.DEFAULTS.CONCURRENCY)
    );
    const requestedDelay = Number(settings.delay ?? CONFIG.DEFAULTS.DELAY_MS);
    const requestedDepth = Math.trunc(Number(settings.maxDepth ?? CONFIG.DEFAULTS.MAX_DEPTH));

    this.settings = {
      crawlMode:
        typeof settings.crawlMode === 'boolean' ? settings.crawlMode : CONFIG.DEFAULTS.CRAWL_MODE,
      maxPages: clamp(
        Number.isFinite(requestedPages) ? requestedPages : CONFIG.DEFAULTS.MAX_PAGES,
        CONFIG.LIMITS.MIN_PAGES,
        CONFIG.LIMITS.MAX_PAGES
      ),
      concurrency: clamp(
        Number.isFinite(requestedConcurrency) ? requestedConcurrency : CONFIG.DEFAULTS.CONCURRENCY,
        CONFIG.LIMITS.MIN_CONCURRENCY,
        CONFIG.LIMITS.MAX_CONCURRENCY
      ),
      delay:
        Number.isFinite(requestedDelay) && requestedDelay > 0
          ? clamp(requestedDelay, 0, CONFIG.LIMITS.MAX_DELAY_MS)
          : 0,
      maxDepth: clamp(
        Number.isFinite(requestedDepth) ? requestedDepth : CONFIG.DEFAULTS.MAX_DEPTH,
        CONFIG.LIMITS.MIN_DEPTH,
        CONFIG.LIMITS.MAX_DEPTH
      ),
    };

    this.queue = [this.startingUrl];
    this.overflow = [];
    this.overflowNotified = false;
    this.visited = new Set([this.startingUrl]);
    this.depths = new Map([[this.startingUrl, 0]]);
    this.failures = new Map();
    this.skippedCount = 0;
    this.logs = [];
    this.lastStatus = 'Starting scraping task...';
    this.attempts = 0;
    this.inProgress = 0;
    this.offscreenReady = null;
    this.nextStart = 0;
    this.abort = false;
    this.abortController = new AbortController();

    this.contentMap = new Map();
  }

  canSchedule() {
    if (this.abort || (this.queue.length === 0 && this.overflow.length === 0)) {
      return false;
    }

    if (this.contentMap.size + this.inProgress >= this.settings.maxPages) {
      return false;
    }

    if (this.attempts + this.inProgress >= this.settings.maxPages * 2) {
      return false;
    }

    return true;
  }

  get signal() {
    return this.abortController.signal;
  }

  // Stop scheduling and cancel waits, fetches, and body reads in flight.
  stop() {
    this.abort = true;
    this.queue = [];
    this.overflow = [];
    this.abortController.abort();
  }

  getNextUrl(activeDepth) {
    // A slower sibling can still discover a shorter route to the next page.
    if (
      this.settings.maxDepth &&
      activeDepth !== undefined &&
      this.depths.get(this.queue[0] ?? this.overflow[0]) !== activeDepth
    ) {
      return null;
    }
    const next = this.queue.shift() ?? this.overflow.shift() ?? null;
    const backlogCap = Math.min(CONFIG.LIMITS.MAX_PAGES, this.settings.maxPages * 4);
    while (this.queue.length < backlogCap && this.overflow.length > 0) {
      this.queue.push(this.overflow.shift());
    }
    return next;
  }

  addToQueue(url, depth = 1) {
    if (!url) {
      return false;
    }

    if (this.settings.maxDepth > 0 && depth > this.settings.maxDepth) {
      return false;
    }

    const normalized = normalizeUrl(url);
    if (!normalized || this.visited.has(normalized)) {
      return false;
    }

    const backlogCap = Math.min(CONFIG.LIMITS.MAX_PAGES, this.settings.maxPages * 4);
    if (this.queue.length < backlogCap) {
      this.queue.push(normalized);
      this.visited.add(normalized);
      this.depths.set(normalized, depth);
      return true;
    }

    const overflowCap = Math.min(CONFIG.LIMITS.MAX_PAGES * 2, this.settings.maxPages * 16);
    if (this.overflow.length < overflowCap) {
      this.overflow.push(normalized);
      this.visited.add(normalized);
      this.depths.set(normalized, depth);
      return true;
    }

    return false;
  }

  getDepth(url) {
    const normalized = normalizeUrl(url);
    return this.depths.get(normalized) ?? 0;
  }

  recordFailure(url, reason) {
    const key = normalizeUrl(url) || String(url || '');
    if (!key || this.failures.has(key)) {
      return false;
    }
    if (this.failures.size >= this.settings.maxPages * 2) {
      return false;
    }
    this.failures.set(key, String(reason || 'Unknown error'));
    return true;
  }

  recordSkip() {
    this.skippedCount += 1;
  }

  addLog(line) {
    if (typeof line !== 'string' || !line.trim()) {
      return;
    }
    this.logs.push(line);
    if (this.logs.length > CONFIG.LIMITS.MAX_LOG_ENTRIES) {
      this.logs.splice(0, this.logs.length - CONFIG.LIMITS.MAX_LOG_ENTRIES);
    }
  }

  estimatedTotal(adjustInProgress = 0) {
    if (!this.settings.crawlMode) {
      return 1;
    }
    return Math.min(
      this.settings.maxPages,
      this.contentMap.size +
        this.queue.length +
        this.overflow.length +
        Math.max(0, this.inProgress - adjustInProgress)
    );
  }

  addContent(url, content) {
    const normalized = normalizeUrl(url);
    if (!normalized || this.contentMap.has(normalized)) {
      return false;
    }

    this.visited.add(normalized);
    this.contentMap.set(normalized, {
      title: content?.title || normalized,
      textContent: content?.textContent ?? '',
    });

    return true;
  }
}
