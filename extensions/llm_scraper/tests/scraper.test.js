import { describe, test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { PageScraper } from '../src/background/scraper.js';
import { extractPageContent } from '../src/shared/extractor.js';
import { TaskManager } from '../src/background/taskManager.js';
import { TaskState } from '../src/background/taskState.js';
import { createChromeMock } from './chrome-mock.js';
import { CONFIG } from '../src/shared/config.js';

const createTask = () =>
  new TaskState(1, 'https://example.com', { maxPages: 5, concurrency: 1, crawlMode: true });

function queueExecuteScript(chromeApi, results) {
  const base = chromeApi.scripting.executeScript.mock.callCount();
  results.forEach((result, index) => {
    chromeApi.scripting.executeScript.mock.mockImplementationOnce(
      () => Promise.resolve(result),
      base + index
    );
  });
}

function utf16be(text) {
  const le = Buffer.from(text, 'utf16le');
  const be = Buffer.alloc(le.length);
  for (let index = 0; index < le.length; index += 2) {
    be[index] = le[index + 1];
    be[index + 1] = le[index];
  }
  return be;
}

function withDom(html, run) {
  const dom = new JSDOM(
    `<!doctype html><html><head><title>Original title</title></head><body>${html}</body></html>`,
    {
      url: 'https://example.com/',
    }
  );
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  try {
    return run(dom);
  } finally {
    delete globalThis.window;
    delete globalThis.document;
  }
}

describe('PageScraper', () => {
  let scraper;
  let taskManager;
  let task;

  beforeEach(() => {
    globalThis.chrome = createChromeMock();
    globalThis.fetch = mock.fn(() => Promise.reject(new Error('no static fetch')));
    taskManager = new TaskManager();
    scraper = new PageScraper(taskManager);
    task = createTask();
  });

  test('reserves 15 simultaneous starts when the delay is zero', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1000 });
    assert.deepEqual(
      Array.from({ length: 15 }, () => scraper.reserveStart(task)),
      Array(15).fill(1000)
    );
  });

  test('uses the complete starting tab without fetching, collecting links, or closing it', async () => {
    const single = new TaskState(17, 'https://example.com/');
    assert.equal(await scraper.scrape(single, single.startingUrl), true);
    const { target, args } = chrome.scripting.executeScript.mock.calls.at(-1).arguments[0];
    assert.equal(target.tabId, 17);
    assert.deepEqual(args, [null, null, false]);
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(chrome.tabs.create.mock.callCount(), 0);
    assert.equal(chrome.tabs.remove.mock.callCount(), 0);
  });

  test('uses cache defaults and shares offscreen setup across concurrent pages at max depth', async () => {
    task.settings.maxDepth = 1;
    const pages = ['https://example.com/a', 'https://example.com/b'];
    globalThis.fetch = mock.fn(async (url) => ({
      url,
      headers: { get: () => 'text/html' },
      text: async () => '<p>Body</p>',
    }));
    chrome.runtime.sendMessage.mock.mockImplementation(async () => ({
      content: 'Body '.repeat(50),
    }));
    await Promise.all(
      pages.map((url) => {
        task.addToQueue(url, 1);
        return scraper.scrape(task, url);
      })
    );
    assert.equal(task.contentMap.size, 2);
    assert.equal(chrome.runtime.getContexts.mock.callCount(), 1);
    assert.ok(fetch.mock.calls.every((call) => call.arguments[1].cache === 'default'));
    assert.ok(
      chrome.runtime.sendMessage.mock.calls.every(
        (call) => call.arguments[0].collectLinks === false
      )
    );
  });

  test('does not retry a rejected cross-origin fetch as a navigation', async () => {
    globalThis.fetch = mock.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    assert.equal(await scraper.scrape(task, 'https://example.com/out'), false);
    assert.equal(chrome.tabs.create.mock.callCount(), 0);
    assert.equal(task.failures.size, 1);
  });

  test('strips credentials from redirects and plain text titles, and normalizes newlines', async () => {
    const url = 'https://example.com/notes';
    globalThis.fetch = mock.fn(async () => ({
      url: 'https://reader:pass@example.com/notes',
      headers: { get: () => 'text/plain' },
      text: async () => 'Line one\r\nLine two',
    }));
    await scraper.scrape(task, url);
    assert.deepEqual(task.contentMap.get(url), { title: url, textContent: 'Line one\nLine two' });
    taskManager.sendStatus = mock.fn();
    scraper.leftSite(task, url, 'https://reader:pass@example.org/');
    const debug = taskManager.sendStatus.mock.calls[0].arguments[1].debug;
    assert.ok(debug.includes('https://example.org/'));
    assert.doesNotMatch(debug, /reader|pass/);
  });

  test('reserves start offsets before any timer fires', () => {
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
    try {
      task.settings.delay = 1000;
      const starts = [
        scraper.reserveStart(task),
        scraper.reserveStart(task),
        scraper.reserveStart(task),
      ];
      assert.deepEqual(starts, [1_000_000, 1_001_000, 1_002_000]);
    } finally {
      mock.timers.reset();
    }
  });

  test('does not count a failed tab as a saved page', async () => {
    chrome.tabs.create.mock.mockImplementationOnce(() => Promise.reject(new Error('no tab')), 0);

    const result = await scraper.scrape(task, 'https://example.com/missing');

    assert.equal(result, false);
    assert.equal(task.contentMap.size, 0);
    assert.equal(task.attempts, 1);
    assert.equal(task.contentMap.size, 0);
  });

  test('reports one saved page after a failed attempt', async () => {
    chrome.tabs.create.mock.mockImplementationOnce(() => Promise.reject(new Error('no tab')), 0);
    await scraper.scrape(task, 'https://example.com/missing');
    task.nextStart = 0;
    queueExecuteScript(chrome, [
      [{ result: null }],
      [
        {
          result: {
            url: 'https://example.com/ok',
            title: 'Ok',
            content: 'Body text',
            links: [],
          },
        },
      ],
    ]);
    const statuses = [];
    taskManager.sendStatus = (_id, data) => {
      statuses.push(data);
    };

    const ok = await scraper.scrape(task, 'https://example.com/ok');

    assert.equal(ok, true);
    assert.equal(task.contentMap.size, 1);
    assert.equal(task.attempts, 2);
    assert.ok(
      statuses.some((status) => status.status === 'Scraped 1 page(s)' && status.processed === 1)
    );
  });

  test('returns false for invalid URLs', async () => {
    const result = await scraper.scrape(task, 'not-a-url');
    assert.equal(result, false);
    assert.equal(task.contentMap.size, 0);
  });

  test('skips excluded extensions', async () => {
    const result = await scraper.scrape(task, 'https://example.com/file.pdf');
    assert.equal(result, false);
    assert.equal(task.contentMap.size, 0);
  });

  test('extracts content and queues links', async () => {
    queueExecuteScript(chrome, [
      [{ result: null }],
      [
        {
          result: {
            url: 'https://example.com/about',
            title: 'About',
            content: 'About page content',
            links: ['https://example.com/team', 'https://other.com/skip'],
          },
        },
      ],
    ]);

    const result = await scraper.scrape(task, 'https://example.com/about');

    assert.equal(result, true);
    assert.equal(task.contentMap.size, 1);
    assert.deepEqual(task.contentMap.get('https://example.com/about'), {
      title: 'About',
      textContent: 'About page content',
    });
    assert.ok(task.queue.includes('https://example.com/team'));
    assert.equal(task.queue.includes('https://other.com/skip'), false);
  });

  test('does not scrape when task is already aborted', async () => {
    task.abort = true;

    const result = await scraper.scrape(task, 'https://example.com/about');

    assert.equal(result, false);
    assert.equal(chrome.tabs.create.mock.callCount(), 0);
  });

  test('stops before extraction when cancellation arrives during page load', async () => {
    mock.method(scraper, 'waitForTabLoad', async () => {
      task.abort = true;
    });

    const result = await scraper.scrape(task, 'https://example.com/about');

    assert.equal(result, false);
    assert.equal(chrome.scripting.executeScript.mock.callCount(), 0);
    assert.deepEqual(chrome.tabs.remove.mock.calls[0].arguments, [1]);
  });

  test('queues the www pair and standard ports, and drops other hosts and ports', () => {
    scraper.enqueueDiscoveredLinks(task, [
      'https://www.example.com/about',
      'https://other.example.com/',
      'https://other.com/',
      'https://example.com:8443/admin',
      'https://example.com:443/explicit',
      'https://example.com/explicit',
      'http://example.com/plain',
    ]);

    assert.ok(task.queue.includes('https://www.example.com/about'));
    assert.ok(task.queue.includes('http://example.com/plain'));
    assert.equal(task.queue.filter((url) => url === 'https://example.com/explicit').length, 1);
    assert.equal(task.queue.includes('https://other.example.com/'), false);
    assert.equal(task.queue.includes('https://other.com/'), false);
    assert.equal(task.queue.includes('https://example.com:8443/admin'), false);

    const wwwTask = new TaskState(2, 'https://www.example.com/', {
      maxPages: 5,
      crawlMode: true,
    });
    scraper.enqueueDiscoveredLinks(wwwTask, [
      'https://example.com/about',
      'https://blog.example.com/no',
    ]);
    assert.ok(wwwTask.queue.includes('https://example.com/about'));
    assert.equal(wwwTask.queue.includes('https://blog.example.com/no'), false);

    const custom = new TaskState(3, 'https://example.com:8443/', {
      maxPages: 5,
      crawlMode: true,
    });
    scraper.enqueueDiscoveredLinks(custom, [
      'https://example.com/home',
      'https://example.com:8443/admin',
      'http://example.com:8443/also',
    ]);
    assert.ok(custom.queue.includes('https://example.com:8443/admin'));
    assert.ok(custom.queue.includes('http://example.com:8443/also'));
    assert.equal(custom.queue.includes('https://example.com/home'), false);
  });

  test('queues only valid same-domain links when crawl mode is enabled', () => {
    scraper.enqueueDiscoveredLinks(task, [
      'https://example.com/team',
      'https://example.com/team?ref=1',
      'https://example.com/report.pdf',
      'https://other.com/skip',
      'mailto:test@example.com',
      null,
    ]);

    assert.ok(task.queue.includes('https://example.com/team'));
    assert.equal(task.queue.filter((url) => url === 'https://example.com/team').length, 1);
    assert.equal(task.queue.includes('https://example.com/report.pdf'), false);
    assert.equal(task.queue.includes('https://other.com/skip'), false);
  });

  test('fetches a long article without opening a tab', async () => {
    const sentence = 'Alpha beta gamma delta epsilon. ';
    const html = `<!DOCTYPE html><html><head><title>Fetched title</title></head><body><article><p>${sentence.repeat(12)}</p><a href="https://example.com/next">Next</a><a href="mailto:person@example.com">Mail</a></article></body></html>`;
    globalThis.fetch = mock.fn(async () => ({
      url: 'https://example.com/article',
      headers: { get: () => 'text/html; charset=utf-8' },
      text: async () => html,
    }));
    chrome.runtime.sendMessage.mock.mockImplementation(async (message) => {
      assert.equal(message.action, 'parse-html');
      return {
        title: 'Fetched title',
        content: sentence.repeat(12),
        links: ['https://example.com/next'],
      };
    });

    const result = await scraper.scrape(task, 'https://example.com/article');

    assert.equal(result, true);
    assert.equal(chrome.tabs.create.mock.callCount(), 0);
    assert.equal(task.contentMap.get('https://example.com/article').title, 'Fetched title');
    assert.match(
      task.contentMap.get('https://example.com/article').textContent,
      /Alpha beta gamma delta epsilon/
    );
    assert.ok(task.queue.includes('https://example.com/next'));
    assert.equal(
      task.queue.every((link) => link.startsWith('https://') || link.startsWith('http://')),
      true
    );
    assert.equal(
      task.queue.some((link) => link.startsWith('mailto:')),
      false
    );
  });

  test('decodes a streamed Latin-1 response using the header charset', async () => {
    const text = 'Café déjà vu. '.repeat(30);
    globalThis.fetch = mock.fn(async (url) => ({
      url,
      headers: { get: () => 'text/html; charset="ISO-8859-1"' },
      body: new Response(Buffer.from(`<article>${text}</article>`, 'latin1')).body,
    }));
    chrome.runtime.sendMessage.mock.mockImplementation(async ({ html }) => {
      assert.ok(html.includes(text));
      return { url: 'https://example.com/latin', title: 'Latin', content: text, links: [] };
    });
    assert.equal(await scraper.scrape(task, 'https://example.com/latin'), true);
    assert.equal(chrome.tabs.create.mock.callCount(), 0);
    assert.equal(task.contentMap.get('https://example.com/latin').textContent, text);
  });

  for (const type of ['', 'text/html']) {
    test(`uses the browser encoding rules for meta charset with type ${type}`, async () => {
      globalThis.fetch = mock.fn(async (url) => ({
        url,
        headers: { get: () => type },
        body: new Response(
          Buffer.from(
            `<meta charset="iso-8859-1"><article>${'Café '.repeat(40)}</article>`,
            'latin1'
          )
        ).body,
      }));
      chrome.runtime.sendMessage.mock.mockImplementation(async ({ html }) => ({
        url: 'https://example.com/latin',
        title: 'Static',
        content: html,
        links: [],
      }));
      const text = 'Café '.repeat(40);
      queueExecuteScript(chrome, [
        [{ result: null }],
        [
          {
            result: {
              url: 'https://example.com/latin',
              title: 'Latin meta',
              content: text,
              links: [],
            },
          },
        ],
      ]);
      assert.equal(await scraper.scrape(task, 'https://example.com/latin'), true);
      assert.equal(chrome.tabs.create.mock.callCount(), 1);
      assert.equal(task.contentMap.get('https://example.com/latin').textContent, text);
    });
  }

  test('keeps a utf-8 meta page on the static path', async () => {
    const cases = [
      '<meta charset="utf-8">',
      '<meta charset="utf8">',
      '<meta charset="UTF-8">',
      '<meta charset="unicode-1-1-utf-8">',
      '<meta http-equiv="Content-Type" content="text/html; charset=utf-8">',
      '<meta http-equiv="content-type" content="text/html">',
      '<meta name="description" content="charset=iso-8859-1">',
    ];
    for (const [index, meta] of cases.entries()) {
      const text = `Café static ${index} `.repeat(12);
      const pageUrl = `https://example.com/utf8-meta-${index}`;
      const html = `<!doctype html><html><head>${meta}<title>Meta</title></head><body><article><p>${text}</p></article></body></html>`;
      globalThis.fetch = mock.fn(async (url) => ({
        url,
        headers: { get: () => 'text/html' },
        body: new Response(Buffer.from(html, 'utf8')).body,
      }));
      chrome.runtime.sendMessage.mock.mockImplementation(async ({ html: body }) => {
        assert.match(body, /Café/);
        return { url: pageUrl, title: 'Meta', content: text, links: [] };
      });
      task.nextStart = 0;
      const tabsBefore = chrome.tabs.create.mock.callCount();

      assert.equal(await scraper.scrape(task, pageUrl), true, meta);
      assert.equal(chrome.tabs.create.mock.callCount(), tabsBefore, meta);
      assert.equal(task.contentMap.get(pageUrl).textContent, text, meta);
    }
  });

  test('opens a tab when a meta charset names another encoding', async () => {
    const text = 'Euro mark '.repeat(20);
    const html =
      '<meta http-equiv="Content-Type" content="text/html; charset=windows-1252">' +
      `<article>${text}</article>`;
    globalThis.fetch = mock.fn(async (url) => ({
      url,
      headers: { get: () => 'text/html' },
      body: new Response(Buffer.from(html, 'utf8')).body,
    }));
    queueExecuteScript(chrome, [
      [{ result: null }],
      [
        {
          result: {
            url: 'https://example.com/equiv',
            title: 'Equiv',
            content: text,
            links: [],
          },
        },
      ],
    ]);

    assert.equal(await scraper.scrape(task, 'https://example.com/equiv'), true);
    assert.equal(chrome.tabs.create.mock.callCount(), 1);
    assert.equal(task.contentMap.get('https://example.com/equiv').textContent, text);
  });

  test('opens a tab when the meta charset label is invalid', async () => {
    const cases = ['<meta charset="x-not-a-charset">', '<meta charset="">', '<meta charset=>'];
    const pages = cases.map((meta, index) => {
      const text = `Plain static page ${index}. `.repeat(12);
      return { meta, text, pageUrl: `https://example.com/bad-meta-${index}` };
    });
    queueExecuteScript(
      chrome,
      pages.flatMap(({ text, pageUrl }) => [
        [{ result: null }],
        [{ result: { url: pageUrl, title: 'Bad meta', content: text, links: [] } }],
      ])
    );
    for (const { meta, text, pageUrl } of pages) {
      const html = `<head>${meta}</head><article>${text}</article>`;
      globalThis.fetch = mock.fn(async (url) => ({
        url,
        headers: { get: () => 'text/html' },
        body: new Response(Buffer.from(html, 'utf8')).body,
      }));
      task.nextStart = 0;

      assert.equal(await scraper.scrape(task, pageUrl), true, meta);
      assert.equal(task.contentMap.get(pageUrl).textContent, text, meta);
    }
    assert.equal(chrome.tabs.create.mock.callCount(), pages.length);
  });

  test('keeps a header charset when the meta charset names a different encoding', async () => {
    const text = 'Café '.repeat(40);
    const html = `<meta charset="utf-8"><article>${text}</article>`;
    globalThis.fetch = mock.fn(async (url) => ({
      url,
      headers: { get: () => 'text/html; charset=iso-8859-1' },
      body: new Response(Buffer.from(html, 'latin1')).body,
    }));
    chrome.runtime.sendMessage.mock.mockImplementation(async ({ html: body }) => {
      assert.match(body, /Café/);
      return {
        url: 'https://example.com/header-wins',
        title: 'Header',
        content: text,
        links: [],
      };
    });

    assert.equal(await scraper.scrape(task, 'https://example.com/header-wins'), true);
    assert.equal(chrome.tabs.create.mock.callCount(), 0);
    assert.equal(task.contentMap.get('https://example.com/header-wins').textContent, text);
  });

  test('a utf-8 BOM overrides the header charset', async () => {
    const text = 'Café '.repeat(30);
    const html = `<article>${text}</article>`;
    const encoded = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(html, 'utf8')]);
    let seen = '';
    globalThis.fetch = mock.fn(async (url) => ({
      url,
      headers: { get: () => 'text/html; charset=iso-8859-1' },
      body: new Response(encoded).body,
    }));
    chrome.runtime.sendMessage.mock.mockImplementation(async ({ html: body }) => {
      seen = body;
      return { url: 'https://example.com/bom', title: 'Bom', content: text, links: [] };
    });

    assert.equal(await scraper.scrape(task, 'https://example.com/bom'), true);
    assert.equal(chrome.tabs.create.mock.callCount(), 0);
    assert.match(seen, /Café/);
    assert.equal(seen.includes('Ã'), false);
    assert.equal(seen.includes('\uFEFF'), false);
  });

  test('a utf-8 BOM overrides an unknown header charset', async () => {
    const text = 'Café '.repeat(30);
    const html = `<article>${text}</article>`;
    const encoded = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(html, 'utf8')]);
    let seen = '';
    globalThis.fetch = mock.fn(async (url) => ({
      url,
      headers: { get: () => 'text/html; charset=x-bogus-label' },
      body: new Response(encoded).body,
    }));
    chrome.runtime.sendMessage.mock.mockImplementation(async ({ html: body }) => {
      seen = body;
      return { url: 'https://example.com/bom-bogus', title: 'Bom', content: text, links: [] };
    });

    assert.equal(await scraper.scrape(task, 'https://example.com/bom-bogus'), true);
    assert.equal(chrome.tabs.create.mock.callCount(), 0);
    assert.match(seen, /Café/);
  });

  test('a byte-order mark split across chunks overrides the header charset', async () => {
    const text = 'Café '.repeat(30);
    const html = `<article>${text}</article>`;
    const cases = [
      {
        name: 'utf-8',
        chunks: [
          new Uint8Array([0xef]),
          new Uint8Array([0xbb, 0xbf]),
          new Uint8Array(Buffer.from(html, 'utf8')),
        ],
      },
      {
        name: 'utf-16le',
        chunks: [
          new Uint8Array([0xff]),
          new Uint8Array([0xfe]),
          new Uint8Array(Buffer.from(html, 'utf16le')),
        ],
      },
      {
        name: 'utf-16be',
        chunks: [new Uint8Array([0xfe]), new Uint8Array([0xff]), utf16be(html)],
      },
    ];
    for (const [index, item] of cases.entries()) {
      let cursor = 0;
      let cancelled = 0;
      let seen = '';
      const pageUrl = `https://example.com/bom-split-${index}`;
      globalThis.fetch = mock.fn(async (url) => ({
        url,
        headers: { get: () => 'text/html; charset=iso-8859-1' },
        body: {
          getReader: () => ({
            read: async () => {
              if (cursor >= item.chunks.length) {
                return { done: true, value: undefined };
              }
              const value = item.chunks[cursor];
              cursor += 1;
              return { done: false, value };
            },
            cancel: async () => {
              cancelled += 1;
            },
          }),
        },
      }));
      chrome.runtime.sendMessage.mock.mockImplementation(async ({ html: body }) => {
        seen = body;
        return { url: pageUrl, title: 'Bom', content: text, links: [] };
      });
      task.nextStart = 0;

      assert.equal(await scraper.scrape(task, pageUrl), true, item.name);
      assert.equal(chrome.tabs.create.mock.callCount(), 0, item.name);
      assert.match(seen, /Café/, item.name);
      assert.equal(seen.includes('\uFEFF'), false, item.name);
      assert.equal(cancelled, 1, item.name);
    }
  });

  test('cancels the body when the charset label is unknown', async () => {
    let cancelled = 0;
    const text = 'Plain ascii page. '.repeat(20);
    const html = `<article>${text}</article>`;
    const debug = [];
    const sendStatus = taskManager.sendStatus.bind(taskManager);
    taskManager.sendStatus = (id, data) => {
      if (data.debug) {
        debug.push(data.debug);
      }
      return sendStatus(id, data);
    };
    globalThis.fetch = mock.fn(async (url) => ({
      url,
      headers: { get: () => 'text/html; charset=x-bogus-label' },
      body: {
        getReader() {
          return {
            read: async () => ({ done: false, value: new TextEncoder().encode(html) }),
            cancel: async () => {
              cancelled += 1;
            },
          };
        },
      },
    }));
    queueExecuteScript(chrome, [
      [{ result: null }],
      [{ result: { url: 'https://example.com/bogus', title: 'Bogus', content: text, links: [] } }],
    ]);

    assert.equal(await scraper.scrape(task, 'https://example.com/bogus'), true);
    assert.equal(cancelled, 1);
    assert.equal(chrome.tabs.create.mock.callCount(), 1);
    assert.equal(task.contentMap.get('https://example.com/bogus').textContent, text);
    assert.ok(debug.some((line) => line.includes('x-bogus-label')));
  });

  test('opens a tab when the fetched body is twenty characters', async () => {
    globalThis.fetch = mock.fn(async () => ({
      url: 'https://example.com/short',
      headers: { get: () => 'text/html' },
      text: async () => '<html><body>12345678901234567890</body></html>',
    }));
    chrome.runtime.sendMessage.mock.mockImplementation(async (message) => ({
      title: 'Short',
      content: '12345678901234567890',
      links: [],
      action: message.action,
    }));

    const result = await scraper.scrape(task, 'https://example.com/short');

    assert.equal(result, true);
    assert.equal(chrome.tabs.create.mock.callCount(), 1);
  });

  test('discards a fetch that redirects off the site', async () => {
    globalThis.fetch = mock.fn(async () => ({
      url: 'https://other.example/landed',
      headers: { get: () => 'text/html' },
      text: async () => '<html><body>not used</body></html>',
    }));

    const result = await scraper.scrape(task, 'https://example.com/start');

    assert.equal(result, false);
    assert.equal(chrome.tabs.create.mock.callCount(), 0);
    assert.equal(task.contentMap.size, 0);
  });

  test('stop ends a fetch whose headers never arrive', async () => {
    task.addContent('https://example.com/saved', { title: 'Saved', textContent: 'kept' });
    globalThis.fetch = mock.fn(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
        })
    );

    const run = scraper.scrape(task, 'https://example.com/stalled');
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
    assert.equal(task.inProgress, 1);
    task.stop();

    assert.equal(await run, false);
    assert.equal(task.inProgress, 0);
    assert.equal(task.contentMap.size, 1);
    assert.equal(chrome.tabs.create.mock.callCount(), 0);
  });

  test('stop ends a body read that stalls after the first chunk', async () => {
    globalThis.fetch = mock.fn(async (url, { signal }) => {
      let sent = false;
      return {
        url,
        headers: { get: () => 'text/html' },
        body: {
          getReader: () => ({
            read: () => {
              if (!sent) {
                sent = true;
                return Promise.resolve({ done: false, value: new TextEncoder().encode('<p>') });
              }
              return new Promise((_resolve, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason));
              });
            },
            cancel: () => Promise.resolve(),
          }),
        },
      };
    });

    const run = scraper.scrape(task, 'https://example.com/slow-body');
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
    task.stop();

    assert.equal(await run, false);
    assert.equal(task.inProgress, 0);
    assert.equal(chrome.tabs.create.mock.callCount(), 0);
  });

  test('stop ends the wait for a reserved start', async () => {
    task.settings.delay = 60000;
    task.nextStart = Date.now() + 60000;
    const run = scraper.scrape(task, 'https://example.com/later');
    task.stop();

    assert.equal(await run, false);
    assert.equal(globalThis.fetch.mock.callCount(), 0);
  });

  test('stop ends the wait for a tab to load', async () => {
    chrome.tabs.get.mock.mockImplementation((tabId, callback) => {
      callback({ id: tabId, status: 'loading' });
    });
    const run = scraper.scrape(task, 'https://example.com/tab');
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
    task.stop();

    assert.equal(await run, false);
    assert.equal(chrome.scripting.executeScript.mock.callCount(), 0);
    assert.deepEqual(chrome.tabs.remove.mock.calls[0].arguments, [1]);
  });

  test('a fetch past its deadline falls back to a tab', async () => {
    const original = CONFIG.TIMEOUTS.STATIC_FETCH;
    CONFIG.TIMEOUTS.STATIC_FETCH = 10;
    // AbortSignal.timeout does not keep Node's event loop alive.
    const keepAlive = setTimeout(() => undefined, 5000);
    try {
      globalThis.fetch = mock.fn(
        (_url, { signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason));
          })
      );
      queueExecuteScript(chrome, [
        [{ result: null }],
        [
          {
            result: {
              url: 'https://example.com/slow',
              title: 'Slow',
              content: 'Tab body',
              links: [],
            },
          },
        ],
      ]);

      const result = await scraper.scrape(task, 'https://example.com/slow');

      assert.equal(result, true);
      assert.equal(chrome.tabs.create.mock.callCount(), 1);
    } finally {
      clearTimeout(keepAlive);
      CONFIG.TIMEOUTS.STATIC_FETCH = original;
    }
  });

  test('drops a tab that a redirect took to another site', async () => {
    const statuses = [];
    taskManager.sendStatus = (_id, data) => {
      statuses.push(data);
    };
    chrome.tabs.get.mock.mockImplementation((tabId, callback) => {
      const tab = { id: tabId, status: 'complete', url: 'https://other.example/' };
      if (callback) {
        callback(tab);
        return undefined;
      }
      return Promise.resolve(tab);
    });

    const result = await scraper.scrape(task, 'https://example.com/moved');

    assert.equal(result, false);
    assert.equal(chrome.scripting.executeScript.mock.callCount(), 0);
    assert.equal(task.contentMap.size, 0);
    assert.deepEqual(chrome.tabs.remove.mock.calls[0].arguments, [1]);
    assert.ok(statuses.some((status) => status.status === 'Skipping redirect off this site'));
  });

  test('drops a tab whose URL is hidden because the site has no access', async () => {
    chrome.tabs.get.mock.mockImplementation((tabId, callback) => {
      const tab = { id: tabId, status: 'complete' };
      if (callback) {
        callback(tab);
        return undefined;
      }
      return Promise.resolve(tab);
    });

    const result = await scraper.scrape(task, 'https://example.com/moved');

    assert.equal(result, false);
    assert.equal(chrome.scripting.executeScript.mock.callCount(), 0);
  });

  test('drops content that was extracted from another site', async () => {
    queueExecuteScript(chrome, [
      [{ result: null }],
      [
        {
          result: {
            url: 'https://other.example/',
            title: 'Other site',
            content: 'Foreign site content',
            links: [],
          },
        },
      ],
    ]);

    const result = await scraper.scrape(task, 'https://example.com/');

    assert.equal(result, false);
    assert.equal(task.contentMap.size, 0);
  });

  test('skips style sheets and scripts served without a file extension', async () => {
    for (const type of ['text/css', 'text/javascript; charset=utf-8', 'application/json']) {
      globalThis.fetch = mock.fn(async (url) => ({
        url,
        headers: { get: () => type },
        text: async () => 'body { color: red; }'.repeat(20),
      }));
      task.nextStart = 0;

      const result = await scraper.scrape(task, 'https://example.com/asset');

      assert.equal(result, false, type);
    }
    assert.equal(chrome.tabs.create.mock.callCount(), 0);
    assert.equal(task.contentMap.size, 0);
  });

  test('renders a hash route in a tab instead of fetching the app shell', async () => {
    queueExecuteScript(chrome, [
      [{ result: null }],
      [
        {
          result: {
            url: 'https://example.com/#/about',
            title: 'About route',
            content: 'Rendered route',
            links: [],
          },
        },
      ],
    ]);

    const result = await scraper.scrape(task, 'https://example.com/#/about');

    assert.equal(result, true);
    assert.equal(globalThis.fetch.mock.callCount(), 0);
    assert.equal(chrome.tabs.create.mock.callCount(), 1);
    assert.equal(task.contentMap.get('https://example.com/#/about').title, 'About route');
  });

  test('stores the final URL after a same-site redirect', async () => {
    globalThis.fetch = mock.fn(async () => ({
      url: 'https://example.com/new',
      headers: { get: () => 'text/html' },
      text: async () => '<article>Final text</article>',
    }));
    chrome.runtime.sendMessage.mock.mockImplementation(async () => ({
      title: 'Final',
      content: 'Final text '.repeat(20),
      links: [],
    }));
    assert.equal(await scraper.scrape(task, 'https://example.com/old'), true);
    assert.equal(task.contentMap.has('https://example.com/new'), true);
    assert.equal(task.contentMap.has('https://example.com/old'), false);
  });

  test('allows a hash route to render after the load event', async () => {
    let text = 'Shell placeholder';
    const timer = setTimeout(() => {
      text = 'Rendered route';
    }, 100);
    try {
      scraper.extractContent = async () => ({
        url: 'https://example.com/#/async',
        title: 'Async',
        content: text,
        links: [],
      });
      assert.equal(await scraper.scrape(task, 'https://example.com/#/async'), true);
      assert.equal(
        task.contentMap.get('https://example.com/#/async').textContent,
        'Rendered route'
      );
    } finally {
      clearTimeout(timer);
    }
  });

  test('logs when Readability is not injected', async () => {
    const statuses = [];
    taskManager.sendStatus = (_id, data) => {
      statuses.push(data);
    };
    chrome.scripting.executeScript.mock.mockImplementation((options) => {
      if (options.files) {
        return Promise.reject(new Error('injection failed'));
      }
      return Promise.resolve([
        {
          result: {
            url: 'https://example.com/page',
            title: 'Tab title',
            content: 'Tab body with enough text',
            links: [],
          },
        },
      ]);
    });

    const result = await scraper.scrape(task, 'https://example.com/page');

    assert.equal(result, true);
    assert.ok(statuses.some((status) => status.debug === 'Readability was not injected'));
  });

  test('isolates start-time pacing across separate tasks', () => {
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 2_000_000 });
    try {
      const taskA = new TaskState(1, 'https://example.com', { delay: 5000 });
      const taskB = new TaskState(2, 'https://example.org', { delay: 5000 });

      assert.equal(scraper.reserveStart(taskA), 2_000_000);
      assert.equal(scraper.reserveStart(taskA), 2_005_000);
      assert.equal(scraper.reserveStart(taskB), 2_000_000);
    } finally {
      mock.timers.reset();
    }
  });

  test('sends Accept header and cancels body on off-site redirect, non-HTML, empty type, and HTTP errors', async () => {
    const seenHeaders = [];
    const makeBody = () => {
      let cancelled = 0;
      return {
        body: {
          cancel: async () => {
            cancelled += 1;
          },
        },
        getCancelled: () => cancelled,
      };
    };

    const cases = [
      {
        name: 'off-site redirect',
        url: 'https://example.com/redirect',
        responseUrl: 'https://other.example/out',
        status: 200,
        contentType: 'text/html',
        expected: false,
      },
      {
        name: 'non-HTML content-type',
        url: 'https://example.com/binary',
        responseUrl: 'https://example.com/binary',
        status: 200,
        contentType: 'application/octet-stream',
        expected: false,
      },
      {
        name: 'empty content-type',
        url: 'https://example.com/empty-ct',
        responseUrl: 'https://example.com/empty-ct',
        status: 200,
        contentType: '',
        expected: true,
      },
      {
        name: 'HTTP 404',
        url: 'https://example.com/missing',
        responseUrl: 'https://example.com/missing',
        status: 404,
        contentType: 'text/html',
        expected: false,
      },
      {
        name: 'HTTP 500',
        url: 'https://example.com/error',
        responseUrl: 'https://example.com/error',
        status: 500,
        contentType: 'text/html',
        expected: false,
      },
      {
        name: 'HTTP 403 tab fallback',
        url: 'https://example.com/protected',
        responseUrl: 'https://example.com/protected',
        status: 403,
        contentType: 'text/html',
        expected: true,
      },
      {
        name: 'HTTP 406 tab fallback',
        url: 'https://example.com/not-acceptable',
        responseUrl: 'https://example.com/not-acceptable',
        status: 406,
        contentType: 'text/html',
        expected: true,
      },
    ];

    for (const item of cases) {
      const tracker = makeBody();
      globalThis.fetch = mock.fn(async (_url, options) => {
        seenHeaders.push(options?.headers?.Accept);
        return {
          url: item.responseUrl,
          status: item.status,
          headers: { get: () => item.contentType },
          body: tracker.body,
        };
      });
      if (item.expected) {
        queueExecuteScript(chrome, [
          [{ result: null }],
          [
            {
              result: { url: item.url, title: item.name, content: 'Tab fallback body', links: [] },
            },
          ],
        ]);
      }
      task.nextStart = 0;

      const result = await scraper.scrape(task, item.url);

      assert.equal(result, item.expected, item.name);
      assert.equal(tracker.getCancelled(), 1, `body should cancel for ${item.name}`);
    }

    assert.ok(
      seenHeaders.every(
        (header) => header === 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1'
      )
    );
    assert.equal(chrome.tabs.create.mock.callCount(), 3);
    assert.equal(task.contentMap.has('https://example.com/missing'), false);
    assert.equal(task.contentMap.has('https://example.com/error'), false);
    assert.equal(task.contentMap.has('https://example.com/protected'), true);
    assert.equal(task.contentMap.has('https://example.com/not-acceptable'), true);
  });

  test('short-circuits text/plain without offscreen parsing and skips empty plain text', async () => {
    globalThis.fetch = mock.fn(async () => ({
      url: 'https://example.com/readme.txt',
      status: 200,
      headers: { get: () => 'text/plain; charset=utf-8' },
      text: async () => '  Short plain text note  ',
    }));

    const ok = await scraper.scrape(task, 'https://example.com/readme.txt');

    assert.equal(ok, true);
    assert.equal(chrome.runtime.sendMessage.mock.callCount(), 0);
    assert.equal(chrome.tabs.create.mock.callCount(), 0);
    assert.deepEqual(task.contentMap.get('https://example.com/readme.txt'), {
      title: 'https://example.com/readme.txt',
      textContent: 'Short plain text note',
    });

    globalThis.fetch = mock.fn(async () => ({
      url: 'https://example.com/empty.txt',
      status: 200,
      headers: { get: () => 'text/plain' },
      text: async () => '   \n\t  ',
    }));
    task.nextStart = 0;

    const empty = await scraper.scrape(task, 'https://example.com/empty.txt');

    assert.equal(empty, false);
    assert.equal(chrome.tabs.create.mock.callCount(), 0);
    assert.equal(task.contentMap.has('https://example.com/empty.txt'), false);
  });

  test('falls back to short static content when tab scrape throws or returns empty', async () => {
    globalThis.fetch = mock.fn(async (url) => ({
      url,
      status: 200,
      headers: { get: () => 'text/html' },
      text: async () => '<html><body>Short static answer</body></html>',
    }));
    chrome.runtime.sendMessage.mock.mockImplementation(async ({ url }) => ({
      title: 'Short Title',
      content: 'Short static answer',
      links: ['https://example.com/from-short'],
      url,
    }));

    // Case 1: tab creation throws
    chrome.tabs.create.mock.mockImplementationOnce(() => Promise.reject(new Error('tab boom')), 0);
    assert.equal(await scraper.scrape(task, 'https://example.com/short-throw'), true);
    assert.equal(
      task.contentMap.get('https://example.com/short-throw').textContent,
      'Short static answer'
    );
    assert.ok(task.queue.includes('https://example.com/from-short'));

    // Case 2: tab returns empty content
    task.nextStart = 0;
    queueExecuteScript(chrome, [
      [{ result: null }],
      [
        {
          result: { url: 'https://example.com/short-empty', title: '', content: '   ', links: [] },
        },
      ],
    ]);
    assert.equal(await scraper.scrape(task, 'https://example.com/short-empty'), true);
    assert.equal(
      task.contentMap.get('https://example.com/short-empty').textContent,
      'Short static answer'
    );

    // Case 3: user abort does NOT save short static fallback
    task.nextStart = 0;
    chrome.tabs.create.mock.mockImplementationOnce(() => {
      task.stop();
      return Promise.reject(new Error('aborted'));
    }, chrome.tabs.create.mock.callCount());
    assert.equal(await scraper.scrape(task, 'https://example.com/short-abort'), false);
    assert.equal(task.contentMap.has('https://example.com/short-abort'), false);
  });

  test('re-checks same-site after the 600ms hash-route wait before injecting scripts', async () => {
    let getCalls = 0;
    chrome.tabs.get.mock.mockImplementation((tabId, callback) => {
      if (typeof callback === 'function') {
        callback({ id: tabId, status: 'complete', url: 'https://example.com/#/redirect' });
        return undefined;
      }
      getCalls += 1;
      const url = getCalls === 1 ? 'https://example.com/#/redirect' : 'https://other.example/evil';
      return Promise.resolve({ id: tabId, status: 'complete', url });
    });

    const result = await scraper.scrape(task, 'https://example.com/#/redirect');

    assert.equal(result, false);
    assert.equal(getCalls, 2);
    assert.equal(chrome.scripting.executeScript.mock.callCount(), 0);
    assert.equal(task.contentMap.size, 0);
  });

  test('waitForTabLoad rejects immediately when the tab is removed or reports lastError', async () => {
    let removedListener = null;
    chrome.tabs.onRemoved.addListener.mock.mockImplementation((fn) => {
      removedListener = fn;
    });
    chrome.tabs.get.mock.mockImplementation((tabId, callback) => {
      callback({ id: tabId, status: 'loading' });
    });

    const waitRemoved = scraper.waitForTabLoad(42, task.signal);
    assert.equal(typeof removedListener, 'function');
    removedListener(99);
    removedListener(42);
    await assert.rejects(waitRemoved, /Tab was closed/);
    assert.equal(chrome.tabs.onRemoved.removeListener.mock.callCount(), 1);

    chrome.tabs.get.mock.mockImplementation((_tabId, callback) => {
      chrome.runtime.lastError = { message: 'No tab with id: 77' };
      callback(undefined);
      chrome.runtime.lastError = null;
    });

    await assert.rejects(scraper.waitForTabLoad(77, task.signal), /No tab with id: 77/);
  });

  test('ignores commented meta charset tags and meta tags after 16 KiB', async () => {
    const text = 'Clean UTF-8 content. '.repeat(12);
    const pad = 'a'.repeat(17000);
    const html = `<!doctype html><html><head><!-- <meta charset="iso-8859-1"> --></head><body><p>${text}</p>${pad}<meta charset="iso-8859-1"></body></html>`;
    globalThis.fetch = mock.fn(async (url) => ({
      url,
      status: 200,
      headers: { get: () => 'text/html' },
      body: new Response(Buffer.from(html, 'utf8')).body,
    }));
    chrome.runtime.sendMessage.mock.mockImplementation(async ({ url }) => ({
      url,
      title: 'UTF8',
      content: text,
      links: [],
    }));

    assert.equal(await scraper.scrape(task, 'https://example.com/commented-meta'), true);
    assert.equal(chrome.tabs.create.mock.callCount(), 0);
  });

  test('emits overflow debug note once when queue cap is exceeded', () => {
    const smallTask = new TaskState(9, 'https://example.com', { maxPages: 1, crawlMode: true });
    const debugs = [];
    taskManager.sendStatus = (_id, data) => {
      if (data.debug) {
        debugs.push(data.debug);
      }
    };

    scraper.enqueueDiscoveredLinks(smallTask, [
      'https://example.com/1',
      'https://example.com/2',
      'https://example.com/3',
      'https://example.com/4',
      'https://example.com/5',
    ]);
    scraper.enqueueDiscoveredLinks(smallTask, ['https://example.com/6']);

    const overflowMessages = debugs.filter((line) => /overflow/i.test(line));
    assert.equal(overflowMessages.length, 1);
    assert.equal(smallTask.overflow.length, 3);
  });

  test('does not save content or enqueue links when aborted right after extraction', async () => {
    queueExecuteScript(chrome, [
      [{ result: null }],
      [
        {
          result: {
            url: 'https://example.com/race',
            title: 'Race',
            content: 'Extracted content',
            links: ['https://example.com/next'],
          },
        },
      ],
    ]);
    const originalExtract = scraper.extractContent.bind(scraper);
    scraper.extractContent = async (tabId) => {
      const result = await originalExtract(tabId);
      task.abort = true;
      return result;
    };

    const ok = await scraper.scrape(task, 'https://example.com/race');

    assert.equal(ok, false);
    assert.equal(task.contentMap.size, 0);
    assert.equal(task.queue.includes('https://example.com/next'), false);
  });

  test('propagates crawl depth and tracks failures and skips in status updates', async () => {
    const depthTask = new TaskState(12, 'https://example.com', {
      maxPages: 10,
      crawlMode: true,
      maxDepth: 1,
    });
    const statuses = [];
    taskManager.sendStatus = (_id, data) => {
      statuses.push(data);
    };

    // Depth 0 -> queues depth 1 link
    queueExecuteScript(chrome, [
      [{ result: null }],
      [
        {
          result: {
            url: 'https://example.com',
            title: 'Home',
            content: 'Home content',
            links: ['https://example.com/level-1'],
          },
        },
      ],
    ]);
    assert.equal(await scraper.scrape(depthTask, 'https://example.com'), true);
    assert.equal(depthTask.getDepth('https://example.com/level-1'), 1);
    assert.ok(depthTask.queue.includes('https://example.com/level-1'));

    // Depth 1 -> depth 2 link is rejected by maxDepth: 1
    depthTask.nextStart = 0;
    queueExecuteScript(chrome, [
      [{ result: null }],
      [
        {
          result: {
            url: 'https://example.com/level-1',
            title: 'Level 1',
            content: 'Level 1 content',
            links: ['https://example.com/level-2'],
          },
        },
      ],
    ]);
    assert.equal(await scraper.scrape(depthTask, 'https://example.com/level-1'), true);
    assert.equal(depthTask.queue.includes('https://example.com/level-2'), false);

    // Record skip and failure counts
    depthTask.nextStart = 0;
    assert.equal(await scraper.scrape(depthTask, 'https://example.com/doc.pdf'), false);
    assert.equal(depthTask.skippedCount, 1);

    globalThis.fetch = mock.fn(async (url) => ({
      url,
      status: 404,
      headers: { get: () => 'text/html' },
      body: { cancel: async () => undefined },
    }));
    depthTask.nextStart = 0;
    assert.equal(await scraper.scrape(depthTask, 'https://example.com/not-found'), false);
    assert.equal(depthTask.failures.get('https://example.com/not-found'), 'HTTP 404');
    assert.ok(statuses.some((s) => s.failed === 1 && s.skipped === 1));
  });

  test('waitForTabLoad resolves on onUpdated loading -> complete and handles timeout and pre-aborted signal', async () => {
    let updateListener = null;
    chrome.tabs.onUpdated.addListener.mock.mockImplementation((fn) => {
      updateListener = fn;
    });
    chrome.tabs.get.mock.mockImplementation((tabId, callback) => {
      callback({ id: tabId, status: 'loading' });
    });

    const waitLoad = scraper.waitForTabLoad(55, task.signal);
    assert.equal(typeof updateListener, 'function');
    updateListener(99, { status: 'complete' });
    updateListener(55, { status: 'loading' });
    updateListener(55, { status: 'complete' });
    await waitLoad;
    assert.equal(chrome.tabs.onUpdated.removeListener.mock.callCount(), 1);

    const originalTimeout = CONFIG.TIMEOUTS.TAB_LOAD;
    CONFIG.TIMEOUTS.TAB_LOAD = 10;
    try {
      await assert.rejects(scraper.waitForTabLoad(56, task.signal), /Tab load timeout/);
    } finally {
      CONFIG.TIMEOUTS.TAB_LOAD = originalTimeout;
    }

    const aborted = new AbortController();
    aborted.abort();
    await scraper.waitForTabLoad(57, aborted.signal);
  });

  test('records failure when tabs.create returns no id or extraction returns empty text', async () => {
    chrome.tabs.create.mock.mockImplementationOnce(() => Promise.resolve({}), 0);
    assert.equal(await scraper.scrape(task, 'https://example.com/no-id'), false);
    assert.equal(task.failures.get('https://example.com/no-id'), 'Failed to create background tab');

    task.nextStart = 0;
    queueExecuteScript(chrome, [
      [{ result: null }],
      [
        {
          result: {
            url: 'https://example.com/blank',
            title: 'Blank',
            content: '   \n\t  ',
            links: [],
          },
        },
      ],
    ]);
    assert.equal(await scraper.scrape(task, 'https://example.com/blank'), false);
    assert.equal(
      task.failures.get('https://example.com/blank'),
      'Content extraction returned empty result'
    );
  });

  test('falls back to a tab when offscreen parse-html rejects, returns error, or returns empty content', async () => {
    const cases = [
      {
        url: 'https://example.com/parse-reject',
        impl: () => Promise.reject(new Error('offscreen crashed')),
      },
      {
        url: 'https://example.com/parse-error',
        impl: async () => ({ error: 'DOM parse failed' }),
      },
      {
        url: 'https://example.com/parse-empty',
        impl: async () => ({ title: 'Empty', content: '   ', links: [] }),
      },
    ];

    for (const item of cases) {
      globalThis.fetch = mock.fn(async (url) => ({
        url,
        status: 200,
        headers: { get: () => 'text/html' },
        text: async () => '<html><body><p>Static HTML</p></body></html>',
      }));
      chrome.runtime.sendMessage.mock.mockImplementation(item.impl);
      queueExecuteScript(chrome, [
        [{ result: null }],
        [
          {
            result: {
              url: item.url,
              title: 'Tab Fallback',
              content: 'Rendered in tab',
              links: [],
            },
          },
        ],
      ]);
      task.nextStart = 0;

      assert.equal(await scraper.scrape(task, item.url), true, item.url);
      assert.equal(task.contentMap.get(item.url).textContent, 'Rendered in tab');
    }
    assert.equal(chrome.tabs.create.mock.callCount(), 3);
  });

  test('skips enqueueDiscoveredLinks when crawlMode is false and handles empty streamed bodies', async () => {
    const singleTask = new TaskState(20, 'https://example.com', { crawlMode: false });
    scraper.enqueueDiscoveredLinks(singleTask, ['https://example.com/ignored']);
    assert.equal(singleTask.queue.length, 1);

    globalThis.fetch = mock.fn(async (url) => ({
      url,
      status: 200,
      headers: { get: () => 'text/html' },
      body: {
        getReader: () => ({
          read: async () => ({ done: true, value: undefined }),
          cancel: async () => undefined,
        }),
      },
    }));
    chrome.runtime.sendMessage.mock.mockImplementation(async () => ({
      title: 'Empty',
      content: '',
      links: [],
    }));
    queueExecuteScript(chrome, [
      [{ result: null }],
      [
        {
          result: {
            url: 'https://example.com/empty-stream',
            title: 'Fallback',
            content: 'Stream fallback content',
            links: [],
          },
        },
      ],
    ]);

    assert.equal(await scraper.scrape(task, 'https://example.com/empty-stream'), true);
  });
});

describe('extractPageContent', () => {
  test('falls back to DOM extraction when Readability.parse throws', () => {
    withDom('<main><p>Recovered fallback content</p></main>', () => {
      window.Readability = class {
        parse() {
          throw new Error('Readability exploded');
        }
      };

      const result = extractPageContent();

      assert.equal(result.title, 'Original title');
      assert.ok(result.content.includes('Recovered fallback content'));
    });
  });

  test('uses Readability when it returns useful text', () => {
    withDom(
      `
      <main>Fallback content</main>
      <a href="https://example.com/a">A</a>
      <a href="mailto:test@example.com">Mail</a>
    `,
      () => {
        window.Readability = class {
          parse() {
            return {
              title: 'Readable title',
              content: 'Readable content with enough text to use. '.repeat(5),
            };
          }
        };

        const result = extractPageContent();

        assert.equal(result.title, 'Readable title');
        assert.ok(result.content.includes('Readable content with enough text to use.'));
        assert.deepEqual(result.links, ['https://example.com/a']);
      }
    );
  });

  test('falls back to main page text when Readability is missing', () => {
    withDom('<main></main>', () => {
      document.querySelector('main').textContent = 'Main content '.repeat(30);

      const result = extractPageContent();

      assert.ok(result.content.includes('Main content'));
    });
  });

  test('runs inside a page without module helpers', () => {
    withDom(
      `
      <a href="https://example.com/a">A</a>
      <a href="mailto:test@example.com">Mail</a>
    `,
      () => {
        const isolated = new Function(`return (${extractPageContent.toString()})`)();
        const result = isolated();
        assert.equal(result.title, 'Original title');
        assert.deepEqual(result.links, ['https://example.com/a']);
      }
    );
  });

  test('resolves links against the base element', () => {
    const cases = [
      ['<base href="https://example.com/docs/">', 'https://example.com/docs/next'],
      ['<base href="/guide/">', 'https://example.com/guide/next'],
      ['<base href="http://[bad">', 'https://example.com/next'],
      ['', 'https://example.com/next'],
    ];
    for (const [base, expected] of cases) {
      const dom = new JSDOM(
        `<!doctype html><html><head>${base}</head><body><a href="next">Next</a></body></html>`,
        { url: 'https://example.com/start' }
      );
      const result = extractPageContent(dom.window.document, 'https://example.com/start');
      assert.deepEqual(result.links, [expected], base);
    }
  });

  test('resolves base links in a parsed copy with no page URL of its own', () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'chrome-extension://ext-id/offscreen.html',
    });
    const parsed = new dom.window.DOMParser().parseFromString(
      '<base href="/docs/"><a href="next">Next</a><a href="https://example.com/abs">Abs</a>',
      'text/html'
    );

    const result = extractPageContent(parsed, 'https://example.com/start');

    assert.deepEqual(result.links, ['https://example.com/docs/next', 'https://example.com/abs']);
  });

  test('uses body text as the last content fallback', () => {
    withDom('<section></section>', () => {
      document.body.textContent = 'Body text fallback';

      const result = extractPageContent();

      assert.equal(result.content, 'Body text fallback');
    });
  });
});
