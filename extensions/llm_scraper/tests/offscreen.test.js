import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { handleOffscreenMessage, installOffscreen } from '../src/offscreen/offscreen.js';
import { createChromeMock } from './chrome-mock.js';

const READABILITY_SOURCE = readFileSync(
  new URL('../src/lib/readability.js', import.meta.url),
  'utf8'
);

describe('offscreen downloads', () => {
  test('builds a blob from pieces for this extension and rejects other senders', async () => {
    const revoked = [];
    const created = [];
    const urlApi = {
      createObjectURL: (blob) => {
        assert.ok(blob instanceof Blob);
        created.push(blob);
        return 'blob:local/markdown';
      },
      revokeObjectURL: (url) => {
        revoked.push(url);
      },
    };

    assert.deepEqual(
      handleOffscreenMessage(
        { action: 'append-download-chunk', id: 'd1', chunk: '# Hi' },
        { id: 'other' },
        'ext-id',
        urlApi
      ),
      { error: 'Rejected sender' }
    );

    assert.deepEqual(
      handleOffscreenMessage(
        { action: 'append-download-chunk', id: 'd1', chunk: '# Hi' },
        { id: 'ext-id', tab: { id: 1 } },
        'ext-id',
        urlApi
      ),
      { error: 'Rejected sender' }
    );

    assert.deepEqual(
      handleOffscreenMessage(
        { action: 'append-download-chunk', id: 'd1', chunk: '# Hi' },
        {},
        undefined,
        urlApi
      ),
      { error: 'Rejected sender' }
    );

    const send = (message) => handleOffscreenMessage(message, { id: 'ext-id' }, 'ext-id', urlApi);
    assert.deepEqual(send(null), { error: 'Invalid message payload' });
    assert.equal(send({ action: 'unknown-action' }), null);
    assert.deepEqual(send({ action: 'append-download-chunk', id: 'd1', chunk: '# Hi' }), {
      ok: true,
    });
    assert.deepEqual(send({ action: 'append-download-chunk', id: 'd1', chunk: ' there' }), {
      ok: true,
    });
    assert.deepEqual(send({ action: 'append-download-chunk', id: 'd1', chunk: 5 }), {
      error: 'Invalid download chunk',
    });
    assert.deepEqual(send({ action: 'create-download-url', id: 'd1', mime: 'text/markdown' }), {
      url: 'blob:local/markdown',
    });
    assert.equal(await created[0].text(), '# Hi there');

    send({ action: 'append-download-chunk', id: 'd2', chunk: 'dropped' });
    assert.deepEqual(send({ action: 'discard-download', id: 'd2' }), { ok: true });
    send({ action: 'create-download-url', id: 'd2' });
    assert.equal(await created[1].text(), '');

    assert.deepEqual(
      handleOffscreenMessage(
        { action: 'revoke-download-url', url: 'blob:local/markdown' },
        { id: 'ext-id' },
        'ext-id',
        urlApi
      ),
      { ok: true }
    );
    assert.deepEqual(revoked, ['blob:local/markdown']);
  });

  test('parses html and keeps only http links', () => {
    const previousParser = globalThis.DOMParser;
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
      url: 'https://example.com/',
    });
    globalThis.DOMParser = dom.window.DOMParser;
    try {
      const sentence = 'Alpha beta gamma delta epsilon. ';
      const html = `<!DOCTYPE html><html><head><title>Fetched title</title></head><body><article><p>${sentence.repeat(12)}</p><a href="https://example.com/next">Next</a><a href="/rel">Rel</a><a href="mailto:person@example.com">Mail</a></article></body></html>`;

      const result = handleOffscreenMessage(
        { action: 'parse-html', html, url: 'https://example.com/article' },
        { id: 'ext-id' },
        'ext-id'
      );

      assert.equal(result.title, 'Fetched title');
      assert.match(result.content, /Alpha beta gamma delta epsilon/);
      assert.deepEqual(result.links, ['https://example.com/next', 'https://example.com/rel']);
    } finally {
      globalThis.DOMParser = previousParser;
    }
  });

  test('resolves relative links against page URL in offscreen Readability without chrome-extension URLs', () => {
    const previousParser = globalThis.DOMParser;
    const previousWindow = globalThis.window;
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
      url: 'chrome-extension://testid/src/offscreen/offscreen.html',
      runScripts: 'outside-only',
    });
    vm.runInContext(READABILITY_SOURCE, dom.getInternalVMContext());
    globalThis.DOMParser = dom.window.DOMParser;
    globalThis.window = dom.window;
    try {
      const paragraph =
        'Detailed article content that is comfortably long enough for Readability to select as the primary readable body of this page. '.repeat(
          4
        );
      const html = `<!DOCTYPE html><html><head><title>Offscreen Article</title></head><body><article><h1>Guide</h1><p>${paragraph}</p><p>Read the <a href="/docs/guide">relative guide link</a> for more details.</p></article></body></html>`;

      const result = handleOffscreenMessage(
        { action: 'parse-html', html, url: 'https://example.com/blog/post' },
        { id: 'ext-id' },
        'ext-id'
      );

      assert.equal(result.title, 'Offscreen Article');
      assert.ok(
        result.content.includes('[relative guide link](<https://example.com/docs/guide>)'),
        `Unexpected content: ${result.content}`
      );
      assert.equal(result.content.includes('chrome-extension://'), false);
      assert.deepEqual(result.links, ['https://example.com/docs/guide']);
    } finally {
      globalThis.DOMParser = previousParser;
      if (previousWindow === undefined) {
        delete globalThis.window;
      } else {
        globalThis.window = previousWindow;
      }
    }
  });

  test('returns an error object when parse-html throws', () => {
    const previousParser = globalThis.DOMParser;
    globalThis.DOMParser = class {
      parseFromString() {
        throw new Error('parser exploded');
      }
    };
    try {
      const result = handleOffscreenMessage(
        { action: 'parse-html', html: '<p>broken</p>', url: 'https://example.com/' },
        { id: 'ext-id' },
        'ext-id'
      );
      assert.deepEqual(result, { error: 'parser exploded' });
    } finally {
      globalThis.DOMParser = previousParser;
    }
  });

  test('installOffscreen wires runtime.onMessage and responds only to handled actions', () => {
    const chromeApi = createChromeMock();
    const listener = installOffscreen(chromeApi, {
      createObjectURL: () => 'blob:test',
      revokeObjectURL: () => undefined,
    });
    assert.equal(chromeApi.runtime.onMessage.addListener.mock.callCount(), 1);

    const responses = [];
    const sendResponse = (value) => {
      responses.push(value);
    };

    assert.equal(
      listener(
        { action: 'discard-download', id: 'missing' },
        { id: chromeApi.runtime.id },
        sendResponse
      ),
      false
    );
    assert.deepEqual(responses, [{ ok: true }]);

    assert.equal(
      listener({ action: 'unrelated' }, { id: chromeApi.runtime.id }, sendResponse),
      false
    );
    assert.equal(responses.length, 1);

    assert.equal(
      listener(
        { action: 'discard-download', id: 'x' },
        { id: chromeApi.runtime.id, tab: { id: 5 } },
        sendResponse
      ),
      false
    );
    assert.deepEqual(responses[1], { error: 'Rejected sender' });
  });
});
