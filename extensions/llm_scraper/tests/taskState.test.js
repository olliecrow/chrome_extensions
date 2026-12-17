import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { TaskState } from '../src/background/taskState.js';

const START_URL = 'https://example.com/posts/welcome?ref=123#top';

describe('TaskState', () => {
  test('normalises starting URL and domain', () => {
    const task = new TaskState(1, START_URL, {});
    assert.equal(task.startingUrl, 'https://example.com/posts/welcome');
    assert.equal(task.startingDomain, 'example.com');
    assert.equal(task.settings.concurrency, 3);
    assert.equal(task.settings.maxPages, 50);
    assert.equal(task.settings.crawlMode, false);
  });

  test('clamps settings to configured limits', () => {
    const task = new TaskState(1, START_URL, {
      maxPages: 9999,
      concurrency: 9999,
      delay: -10,
    });

    assert.equal(task.settings.maxPages, 2000);
    assert.equal(task.settings.concurrency, 15);
    assert.equal(task.settings.delay, 0);
  });

  test('normalises numeric settings to whole pages and workers', () => {
    const task = new TaskState(1, START_URL, {
      maxPages: 3.9,
      concurrency: 2.8,
      crawlMode: 'false',
    });

    assert.equal(task.settings.maxPages, 3);
    assert.equal(task.settings.concurrency, 2);
    assert.equal(task.settings.crawlMode, false);
  });

  test('keeps functional query strings distinct and collapses a trailing slash', () => {
    const task = new TaskState(1, 'https://example.com/docs', { maxPages: 10 });

    assert.equal(task.addToQueue('https://example.com/docs/'), false);
    assert.equal(task.addToQueue('https://example.com/item?id=1'), true);
    assert.equal(task.addToQueue('https://example.com/item?id=2'), true);
    assert.equal(task.addToQueue('https://example.com/item?id=1&utm_source=x'), false);
    assert.deepEqual(task.queue, [
      'https://example.com/docs',
      'https://example.com/item?id=1',
      'https://example.com/item?id=2',
    ]);
  });

  test('tracks visited URLs and prevents duplicates', () => {
    const task = new TaskState(1, START_URL, {});
    const addedFirst = task.addToQueue('https://example.com/about');
    const addedDuplicate = task.addToQueue('https://example.com/about');

    assert.equal(addedFirst, true);
    assert.equal(addedDuplicate, false);
    assert.ok(task.queue.includes('https://example.com/about'));
  });

  test('keeps a backlog past the saved-page cap', () => {
    const task = new TaskState(1, START_URL, { maxPages: 2 });
    assert.equal(task.addToQueue('https://example.com/page-1'), true);
    assert.equal(task.addToQueue('https://example.com/page-2'), true);
    assert.equal(task.addToQueue('https://example.com/page-3'), true);
    assert.equal(task.addToQueue('https://example.com/page-4'), true);
    assert.equal(task.queue.length, 5);
  });

  test('stops scheduling once enough pages are in progress', () => {
    const task = new TaskState(1, START_URL, { maxPages: 2 });
    task.addToQueue('https://example.com/page-1');
    task.addToQueue('https://example.com/page-2');
    task.getNextUrl();
    task.getNextUrl();
    task.inProgress = 2;

    assert.ok(task.queue.length > 0);
    assert.equal(task.canSchedule(), false);
  });

  test('schedules a replacement after a failed attempt', () => {
    const task = new TaskState(1, START_URL, { maxPages: 2 });
    task.addToQueue('https://example.com/next');
    task.attempts = 1;

    assert.equal(task.contentMap.size, 0);
    assert.equal(task.inProgress, 0);
    assert.equal(task.canSchedule(), true);
  });

  test('clamps a huge delay to one minute', () => {
    const task = new TaskState(1, START_URL, { delay: 999999999 });
    assert.equal(task.settings.delay, 60000);
  });

  test('stops scheduling when attempts plus inProgress reach twice the page cap', () => {
    const task = new TaskState(1, START_URL, { maxPages: 2 });
    task.attempts = 3;
    task.inProgress = 1;

    assert.equal(task.canSchedule(), false);
    assert.equal(task.queue.length, 1);
  });

  test('buffers links past the queue cap in overflow and promotes them as the queue drains', () => {
    const task = new TaskState(1, START_URL, { maxPages: 1 });

    // Queue cap for maxPages=1 is 4 (including startingUrl), overflow cap is 16.
    assert.equal(task.addToQueue('https://example.com/a'), true);
    assert.equal(task.addToQueue('https://example.com/b'), true);
    assert.equal(task.addToQueue('https://example.com/c'), true);
    assert.equal(task.queue.length, 4);

    for (let i = 1; i <= 16; i += 1) {
      assert.equal(task.addToQueue(`https://example.com/overflow-${i}`), true);
    }
    assert.equal(task.overflow.length, 16);
    assert.equal(task.addToQueue('https://example.com/too-many'), false);

    // Draining the queue promotes overflow URLs so buffered links are crawled.
    const drained = [];
    for (let next = task.getNextUrl(); next; next = task.getNextUrl()) {
      drained.push(next);
    }
    assert.equal(drained.length, 20);
    assert.ok(drained.includes('https://example.com/overflow-1'));
    assert.ok(drained.includes('https://example.com/overflow-16'));
    assert.equal(task.overflow.length, 0);
  });

  test('records saved redirected URLs in visited so they are not re-crawled', () => {
    const task = new TaskState(1, START_URL, { maxPages: 5 });

    assert.equal(
      task.addContent('https://example.com/redirected-target/', {
        title: 'Target',
        textContent: 'Body',
      }),
      true
    );
    assert.equal(task.visited.has('https://example.com/redirected-target'), true);
    assert.equal(task.addToQueue('https://example.com/redirected-target'), false);
  });

  test('isolates nextStart per task and clears overflow on stop', () => {
    const first = new TaskState(1, START_URL, { maxPages: 1 });
    const second = new TaskState(2, START_URL, { maxPages: 1 });
    first.nextStart = 5000;

    assert.equal(second.nextStart, 0);

    for (let i = 0; i < 6; i += 1) {
      first.addToQueue(`https://example.com/p-${i}`);
    }
    assert.ok(first.overflow.length > 0);
    first.stop();
    assert.equal(first.queue.length, 0);
    assert.equal(first.overflow.length, 0);
  });

  test('canSchedule requires queue capacity and respects abort flag', () => {
    const task = new TaskState(1, START_URL, { concurrency: 1, maxPages: 1 });

    assert.equal(task.canSchedule(), true);
    task.abort = true;
    assert.equal(task.canSchedule(), false);
  });

  test('getNextUrl shifts queue safely', () => {
    const task = new TaskState(1, START_URL, {});
    task.addToQueue('https://example.com/next');

    assert.equal(task.getNextUrl(), 'https://example.com/posts/welcome');
    assert.equal(task.getNextUrl(), 'https://example.com/next');
    assert.equal(task.getNextUrl(), null);
  });

  test('clamps maxDepth and enforces crawl depth limits', () => {
    const unlimited = new TaskState(1, START_URL, {});
    assert.equal(unlimited.settings.maxDepth, 0);
    assert.equal(unlimited.getDepth(START_URL), 0);
    assert.equal(unlimited.addToQueue('https://example.com/deep', 15), true);
    assert.equal(unlimited.getDepth('https://example.com/deep'), 15);

    const clampedHigh = new TaskState(2, START_URL, { maxDepth: 99 });
    assert.equal(clampedHigh.settings.maxDepth, 20);

    const clampedLow = new TaskState(3, START_URL, { maxDepth: -5 });
    assert.equal(clampedLow.settings.maxDepth, 0);

    const limited = new TaskState(4, START_URL, { maxDepth: 2 });
    assert.equal(limited.addToQueue('https://example.com/d1', 1), true);
    assert.equal(limited.addToQueue('https://example.com/d2', 2), true);
    assert.equal(limited.addToQueue('https://example.com/d3', 3), false);
    assert.equal(limited.getDepth('https://example.com/d2'), 2);
  });

  test('tracks capped failures, skips, ring-buffered logs, and estimatedTotal', () => {
    const single = new TaskState(1, START_URL, { maxPages: 10, crawlMode: false });
    assert.equal(single.estimatedTotal(), 1);

    const crawl = new TaskState(2, START_URL, { maxPages: 2, crawlMode: true });
    assert.equal(crawl.recordFailure('https://example.com/f1', 'HTTP 404'), true);
    assert.equal(crawl.recordFailure('https://example.com/f1', 'duplicate'), false);
    assert.equal(crawl.recordFailure('https://example.com/f2', 'HTTP 500'), true);
    assert.equal(crawl.recordFailure('https://example.com/f3', 'timeout'), true);
    assert.equal(crawl.recordFailure('https://example.com/f4', 'boom'), true);
    assert.equal(crawl.recordFailure('https://example.com/f5', 'over cap'), false);
    assert.equal(crawl.failures.size, 4);

    crawl.recordSkip();
    crawl.recordSkip();
    assert.equal(crawl.skippedCount, 2);

    crawl.addLog('');
    crawl.addLog(null);
    for (let i = 1; i <= 60; i += 1) {
      crawl.addLog(`log-${i}`);
    }
    assert.equal(crawl.logs.length, 50);
    assert.equal(crawl.logs[0], 'log-11');
    assert.equal(crawl.logs[49], 'log-60');

    crawl.addContent('https://example.com/saved', { title: 'Saved', textContent: 'x' });
    assert.equal(
      crawl.addContent('https://example.com/saved', { title: 'Duplicate', textContent: 'y' }),
      false
    );
    assert.equal(crawl.addContent('', { title: 'Empty', textContent: 'z' }), false);
    assert.equal(crawl.addToQueue(''), false);
    assert.equal(crawl.addToQueue(null), false);
    crawl.inProgress = 1;
    assert.equal(crawl.estimatedTotal(1), 2);
    assert.equal(crawl.estimatedTotal(0), 2);
  });
});
