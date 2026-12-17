import assert from 'node:assert/strict';
import test from 'node:test';
import { restrictedReason } from '../lib/restricted-url.js';

test('allows ordinary web pages and local files', () => {
  for (const url of [
    'https://example.com/',
    'http://localhost:8080/page',
    'file:///tmp/page.html',
    'https://chrome.google.com/search',
  ]) {
    assert.equal(restrictedReason(url), null, url);
  }
});

test('refuses browser, extension, and other non-web pages', () => {
  for (const url of [
    'chrome://version',
    'chrome://extensions/shortcuts',
    'chrome-extension://abcdefghijklmnopabcdefghijklmnop/options.html',
    'chrome-untrusted://terminal/',
    'chrome-search://local-ntp/local-ntp.html',
    'devtools://devtools/bundled/inspector.html',
    'edge://settings',
    'about:blank',
    'view-source:https://example.com/',
    'data:text/html,hello',
    'javascript:alert(1)',
  ]) {
    assert.match(restrictedReason(url), /does not allow/, url);
  }
});

test('refuses the Chrome Web Store', () => {
  for (const url of [
    'https://chromewebstore.google.com/detail/some-extension/abc',
    'https://CHROMEWEBSTORE.google.com/',
    'https://chrome.google.com/webstore/category/extensions',
  ]) {
    assert.match(restrictedReason(url), /Web Store/, url);
  }
});

test('refuses a missing or invalid address', () => {
  for (const url of [undefined, '', 'not a url']) {
    const reason = restrictedReason(url);
    assert.match(reason, /does not allow extensions/);
    assert.match(reason, /Allow access to file URLs/);
  }
});
