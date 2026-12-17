import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_TITLE_BYTES,
  sanitizeTitle,
  screenshotFilename,
  timestamp,
  truncateUtf8,
} from '../lib/filename.js';

const DATE = new Date(2026, 11, 17, 9, 5, 3);
const bytes = (text) => Buffer.byteLength(text, 'utf8');

test('builds "<title> <local time>.png"', () => {
  assert.equal(timestamp(DATE), '2026-12-17 09.05.03');
  assert.equal(
    screenshotFilename({ title: 'Release notes', url: 'https://example.com/', date: DATE }),
    'Release notes 2026-12-17 09.05.03.png'
  );
});

test('falls back to the host name, then to "Screenshot"', () => {
  const name = (title, url) => screenshotFilename({ title, url, date: DATE });
  assert.equal(name('', 'https://docs.example.com/a'), 'docs.example.com 2026-12-17 09.05.03.png');
  assert.equal(name('???', 'file:///C:/page.html'), 'Screenshot 2026-12-17 09.05.03.png');
  assert.equal(name(undefined, undefined), 'Screenshot 2026-12-17 09.05.03.png');
});

test('removes characters that Windows, macOS, or Linux reject', () => {
  assert.equal(sanitizeTitle('a<b>c:d"e/f\\g|h?i*j~k'), 'a b c d e f g h i j k');
  assert.equal(sanitizeTitle('tab\there\nnew\u0000line'), 'tab here new line');
  assert.equal(sanitizeTitle('  ...hidden.  '), 'hidden');
  assert.equal(sanitizeTitle('ends with dots...'), 'ends with dots');
});

test('removes invisible format characters such as right-to-left overrides', () => {
  assert.equal(sanitizeTitle('invoice\u202Egnp.exe'), 'invoice gnp.exe');
  assert.equal(sanitizeTitle('zero\u200Bwidth'), 'zero width');
});

test('drops joiners at the edges but keeps them inside emoji sequences', () => {
  assert.equal(sanitizeTitle('\u200D'), '');
  assert.equal(sanitizeTitle('\u200C\u200D \u200C'), '');
  assert.equal(sanitizeTitle('\u200Dtitle\u200C'), 'title');
  assert.equal(sanitizeTitle(' \u200D. title .\u200D '), 'title');
  assert.equal(sanitizeTitle('Family 👩‍👩‍👧‍👦 photo'), 'Family 👩‍👩‍👧‍👦 photo');
  assert.equal(
    screenshotFilename({ title: '\u200D', url: 'https://example.com/', date: DATE }),
    'example.com 2026-12-17 09.05.03.png'
  );
});

test('prefixes Windows reserved device names', () => {
  for (const reserved of ['CON', 'con', 'PRN', 'AUX', 'NUL', 'COM1', 'com9', 'LPT1', 'COM¹']) {
    assert.equal(sanitizeTitle(reserved), `_${reserved}`, reserved);
    assert.equal(sanitizeTitle(`${reserved}.txt`), `_${reserved}.txt`, reserved);
    assert.equal(sanitizeTitle(`${reserved} .txt`), `_${reserved} .txt`, reserved);
  }
  for (const allowed of ['CONSOLE', 'COM10', 'console log', 'NULL']) {
    assert.equal(sanitizeTitle(allowed), allowed, allowed);
  }
});

test('the reserved-name prefix stays inside the byte limit', () => {
  const long = sanitizeTitle(`CON.${'a'.repeat(150)}`);
  assert.equal(bytes(long), MAX_TITLE_BYTES);
  assert.ok(long.startsWith('_CON.'), long);

  // One grapheme too big to fit: truncation leaves only the reserved name.
  const zalgo = sanitizeTitle(`CON a${'\u0301'.repeat(200)}`);
  assert.equal(zalgo, '_CON');
});

test('caps the title at the UTF-8 byte limit without splitting characters', () => {
  assert.equal(MAX_TITLE_BYTES, 150);
  const ascii = sanitizeTitle('a'.repeat(400));
  assert.equal(bytes(ascii), 150);

  const cjk = sanitizeTitle('漢'.repeat(100)); // 3 bytes each
  assert.equal(bytes(cjk), 150);
  assert.equal(cjk, '漢'.repeat(50));

  const emoji = sanitizeTitle('👩‍👩‍👧‍👦'.repeat(20)); // 25-byte grapheme clusters
  assert.equal(bytes(emoji), 150);
  assert.equal(emoji, '👩‍👩‍👧‍👦'.repeat(6));

  const mixed = sanitizeTitle(`${'a'.repeat(149)}é`); // é needs 2 bytes
  assert.equal(mixed, 'a'.repeat(149));
});

test('normalizes to NFC so equal titles give equal names', () => {
  assert.equal(sanitizeTitle('Cafe\u0301'), 'Caf\u00e9');
});

test('trims again after cutting so the name never ends in a dot or space', () => {
  const title = sanitizeTitle(`${'a'.repeat(148)}. b`);
  assert.equal(title, `${'a'.repeat(148)}`);
});

test('truncateUtf8 leaves short text alone', () => {
  assert.equal(truncateUtf8('short', 10), 'short');
});

test('the whole filename stays under 255 bytes', () => {
  const name = screenshotFilename({ title: '𝔘'.repeat(500), url: '', date: DATE });
  assert.ok(bytes(name) <= MAX_TITLE_BYTES + 24, `${bytes(name)} bytes`);
});
