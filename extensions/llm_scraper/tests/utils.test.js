import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeUrl,
  isValidUrl,
  extractDomain,
  hasExcludedExtension,
  generateFilename,
  sameSiteHost,
  isSameSite,
  siteOrigins,
  splitText,
  delay,
} from '../src/shared/utils.js';

describe('URL Normalization', () => {
  test('removes hash fragments', () => {
    const url = 'https://example.com/page#section';
    assert.equal(normalizeUrl(url), 'https://example.com/page');
  });

  test('removes tracking parameters and keeps page parameters', () => {
    assert.equal(
      normalizeUrl('https://example.com/page?utm_source=x&id=1'),
      'https://example.com/page?id=1'
    );
    assert.notEqual(
      normalizeUrl('https://example.com/item?id=1'),
      normalizeUrl('https://example.com/item?id=2')
    );
    assert.equal(
      normalizeUrl('https://example.com/item?id=1&utm_source=x'),
      'https://example.com/item?id=1'
    );
    assert.equal(normalizeUrl('https://example.com/p?b=2&a=1'), 'https://example.com/p?a=1&b=2');
    assert.equal(
      normalizeUrl('https://example.com/p?a=2&a=1&a=1&b=3&a=0'),
      'https://example.com/p?a=0&a=1&a=1&a=2&b=3'
    );
    assert.equal(
      normalizeUrl('https://example.com/p?FbClId=abc&id=9'),
      'https://example.com/p?id=9'
    );
  });

  test('removes anchors and tracking parameters', () => {
    assert.equal(
      normalizeUrl('https://example.com/page?utm_campaign=a&id=1#section'),
      'https://example.com/page?id=1'
    );
  });

  test('preserves path structure', () => {
    const url = 'https://example.com/path/to/page';
    assert.equal(normalizeUrl(url), 'https://example.com/path/to/page');
  });

  test('handles URLs with port numbers', () => {
    assert.equal(
      normalizeUrl('https://example.com:8080/page?test=1'),
      'https://example.com:8080/page?test=1'
    );
    assert.equal(normalizeUrl('https://example.com:443/page'), 'https://example.com/page');
  });

  test('returns original URL if invalid', () => {
    const invalidUrl = 'not-a-valid-url';
    assert.equal(normalizeUrl(invalidUrl), invalidUrl);
  });

  test('collapses one trailing slash and keeps the root', () => {
    assert.equal(normalizeUrl('https://example.com/docs/'), 'https://example.com/docs');
    assert.equal(normalizeUrl('https://example.com/page/?id=1'), 'https://example.com/page?id=1');
    assert.equal(normalizeUrl('https://example.com/'), 'https://example.com/');
    assert.equal(normalizeUrl('https://example.com'), 'https://example.com/');
  });

  test('strips embedded URL credentials', () => {
    assert.equal(
      normalizeUrl('https://user:secret@example.com/page?id=1'),
      'https://example.com/page?id=1'
    );
    assert.equal(normalizeUrl('https://user@example.com/page'), 'https://example.com/page');
  });
});

describe('same site', () => {
  test('matches a host with its www form only', () => {
    assert.equal(sameSiteHost('example.com', 'www.example.com'), true);
    assert.equal(sameSiteHost('WWW.Example.com', 'example.com'), true);
    assert.equal(sameSiteHost('example.com', 'example.com'), true);
    assert.equal(sameSiteHost('blog.example.com', 'example.com'), false);
    assert.equal(sameSiteHost('', 'example.com'), false);
  });

  test('allows http and https on the standard ports and rejects a different port', () => {
    assert.equal(isSameSite('https://example.com/a', 'http://www.example.com/b'), true);
    assert.equal(isSameSite('https://example.com/a', 'https://example.com:443/b'), true);
    assert.equal(isSameSite('https://example.com/a', 'https://example.com:8443/admin'), false);
    assert.equal(isSameSite('https://example.com:8443/start', 'https://example.com/home'), false);
    assert.equal(
      isSameSite('https://example.com:8443/start', 'http://example.com:8443/also'),
      true
    );
    assert.equal(isSameSite('https://example.com/a', 'https://other.example.com/'), false);
    assert.equal(isSameSite('not a url', 'https://example.com/'), false);
  });

  test('rejects non-http protocols', () => {
    assert.equal(isSameSite('ftp://example.com/a', 'ftp://example.com/b'), false);
    assert.equal(isSameSite('https://example.com/a', 'ftp://example.com/b'), false);
    assert.equal(isSameSite('ws://example.com:80/a', 'http://example.com/a'), false);
    assert.equal(isSameSite('javascript:alert(1)', 'https://example.com/'), false);
    assert.equal(isSameSite('chrome://extensions', 'chrome://extensions'), false);
    assert.equal(isSameSite('mailto:user@example.com', 'https://example.com/'), false);
  });
});

describe('siteOrigins', () => {
  test('returns the www pair for regular domains', () => {
    assert.deepEqual(siteOrigins('https://example.com/a'), [
      'http://example.com/*',
      'https://example.com/*',
      'http://www.example.com/*',
      'https://www.example.com/*',
    ]);
    assert.deepEqual(siteOrigins('https://www.example.com/a'), [
      'http://www.example.com/*',
      'https://www.example.com/*',
      'http://example.com/*',
      'https://example.com/*',
    ]);
  });

  test('skips www for IPv4, IPv6, and single-label hostnames', () => {
    assert.deepEqual(siteOrigins('http://127.0.0.1:8080/a'), [
      'http://127.0.0.1/*',
      'https://127.0.0.1/*',
    ]);
    assert.deepEqual(siteOrigins('http://[::1]:8080/a'), ['http://[::1]/*', 'https://[::1]/*']);
    assert.deepEqual(siteOrigins('http://localhost:3000/a'), [
      'http://localhost/*',
      'https://localhost/*',
    ]);
    assert.deepEqual(siteOrigins('http://intranet/'), ['http://intranet/*', 'https://intranet/*']);
  });

  test('guards against an empty bare host such as www.', () => {
    assert.deepEqual(siteOrigins('https://www./'), ['http://www./*', 'https://www./*']);
  });
});

describe('URL Validation', () => {
  test('accepts valid HTTP URLs', () => {
    assert.equal(isValidUrl('http://example.com'), true);
  });

  test('accepts valid HTTPS URLs', () => {
    assert.equal(isValidUrl('https://example.com'), true);
  });

  test('accepts local HTTP URLs selected by the user', () => {
    assert.equal(isValidUrl('http://localhost:3000'), true);
    assert.equal(isValidUrl('http://192.168.1.10'), true); // hygiene-allow: private-network
  });

  test('rejects non-HTTP protocols', () => {
    assert.equal(isValidUrl('ftp://example.com'), false);
    assert.equal(isValidUrl('file:///path/to/file'), false);
    assert.equal(isValidUrl('javascript:alert(1)'), false);
  });

  test('rejects invalid URLs', () => {
    assert.equal(isValidUrl('not-a-url'), false);
    assert.equal(isValidUrl(''), false);
    assert.equal(isValidUrl(null), false);
  });
});

describe('Domain Extraction', () => {
  test('extracts domain from simple URL', () => {
    assert.equal(extractDomain('https://example.com/path'), 'example.com');
  });

  test('extracts domain with subdomain', () => {
    assert.equal(extractDomain('https://www.example.com/path'), 'www.example.com');
  });

  test('handles URLs with port', () => {
    assert.equal(extractDomain('https://example.com:8080/path'), 'example.com');
  });

  test('handles invalid URLs gracefully', () => {
    assert.equal(extractDomain('invalid-url'), '');
  });
});

describe('File Extension Filtering', () => {
  const excludedExtensions = ['.pdf', '.jpg', '.zip'];

  test('detects excluded extensions', () => {
    assert.equal(hasExcludedExtension('https://example.com/file.pdf', excludedExtensions), true);
    assert.equal(hasExcludedExtension('https://example.com/image.jpg', excludedExtensions), true);
    assert.equal(hasExcludedExtension('https://example.com/archive.zip', excludedExtensions), true);
  });

  test('allows non-excluded extensions', () => {
    assert.equal(hasExcludedExtension('https://example.com/page.html', excludedExtensions), false);
    assert.equal(hasExcludedExtension('https://example.com/script.js', excludedExtensions), false);
    assert.equal(hasExcludedExtension('https://example.com/page', excludedExtensions), false);
  });

  test('is case insensitive', () => {
    assert.equal(hasExcludedExtension('https://example.com/FILE.PDF', excludedExtensions), true);
    assert.equal(hasExcludedExtension('https://example.com/IMAGE.JPG', excludedExtensions), true);
  });

  test('detects excluded extensions before query strings and hashes', () => {
    assert.equal(
      hasExcludedExtension('https://example.com/file.pdf?download=1', excludedExtensions),
      true
    );
    assert.equal(
      hasExcludedExtension('https://example.com/archive.zip#top', excludedExtensions),
      true
    );
  });
  test('falls back to string suffix matching for invalid URLs', () => {
    assert.equal(hasExcludedExtension('not a valid url/report.pdf', excludedExtensions), true);
    assert.equal(hasExcludedExtension('not a valid url/page', excludedExtensions), false);
  });
});

describe('SPA hash routes', () => {
  test('keeps hash routes, multi-segment routes, and key-value hashes while removing normal anchors', () => {
    assert.equal(
      normalizeUrl('https://example.com/#/docs?tab=1'),
      'https://example.com/#/docs?tab=1'
    );
    assert.equal(
      normalizeUrl('https://example.com/#@team/roadmap'),
      'https://example.com/#@team/roadmap'
    );
    assert.equal(
      normalizeUrl('https://example.com/#v1.2/guide/intro'),
      'https://example.com/#v1.2/guide/intro'
    );
    assert.equal(normalizeUrl('https://example.com/#view=2'), 'https://example.com/#view=2');
    assert.equal(normalizeUrl('https://example.com/page#section'), 'https://example.com/page');
    assert.equal(normalizeUrl('https://example.com/page#'), 'https://example.com/page');
  });
});

describe('Filename Generation', () => {
  test('makes an IPv6 hostname safe for download filenames', () => {
    const host = new URL(`http://[${':'.repeat(2)}1]/`).hostname;
    assert.match(generateFilename(host), /^[A-Za-z0-9_-]+_.*\.md$/);
    assert.match(generateFilename(''), /^scraped-pages_/);
  });

  test('prefixes Windows device names only in the first domain component', () => {
    for (const domain of [
      'con.example',
      'PrN',
      'AUX.org',
      'nul.example',
      'com1.example',
      'COM9.net',
      'Lpt1.net',
      'lpt9.example',
    ]) {
      assert.ok(generateFilename(domain).startsWith(`_${domain}_`), domain);
    }
    for (const domain of ['example.con', 'console.org', 'com0.example', 'lpt10.example']) {
      assert.ok(generateFilename(domain).startsWith(`${domain}_`), domain);
    }
    assert.match(generateFilename('..CON.example'), /^_CON\.example_/);
  });

  test('generates filename with domain and timestamp', () => {
    const domain = 'example.com';
    const filename = generateFilename(domain);

    assert.match(filename, /^example\.com_\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.md$/);
  });

  test('handles domain with subdomain', () => {
    const domain = 'blog.example.com';
    const filename = generateFilename(domain);

    assert.match(filename, /^blog\.example\.com_\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.md$/);
  });

  test('trims leading and trailing dots or dashes and collapses repeated dots', () => {
    assert.match(generateFilename('..example..com..'), /^example\.com_/);
    assert.match(generateFilename('--foo...bar--'), /^foo\.bar_/);
    assert.match(generateFilename('...---...'), /^scraped-pages_/);
    assert.ok(generateFilename('a'.repeat(200)).startsWith(`${'a'.repeat(100)}_`));
    const longDomain = `${'a'.repeat(99)}.b`;
    assert.match(generateFilename(longDomain), new RegExp(`^${'a'.repeat(99)}_`));
  });
});

describe('splitText', () => {
  test('keeps every piece within the size and never splits a surrogate pair', () => {
    const text = `ab😀cd😀`;
    const pieces = splitText(text, 3);
    assert.equal(pieces.join(''), text);
    assert.deepEqual(pieces, ['ab', '😀c', 'd😀']);
    assert.deepEqual(splitText('', 4), []);
    assert.deepEqual(splitText('abcdef', 4), ['abcd', 'ef']);
  });
});

describe('delay', () => {
  test('ends early when the signal aborts', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const wait = delay(60000, controller.signal);
    controller.abort();
    await wait;
    assert.ok(Date.now() - started < 1000);
    await delay(60000, controller.signal);
  });
});
