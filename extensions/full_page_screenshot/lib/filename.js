// Builds a download filename that is valid on Windows, macOS, and Linux.
// Most file systems cap one name at 255 bytes; Chrome may add " (1)" and
// ".crdownload", so the title part stays well below that.
export const MAX_TITLE_BYTES = 150;

// Windows reserves these names, with or without an extension, in any case.
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;
// Characters that Windows or chrome.downloads reject, plus control and
// invisible format characters (such as right-to-left overrides).
const UNSAFE_CHARS = /[<>:"/\\|?*~\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
// Zero-width joiners are format characters too, but emoji sequences need them.
const JOINERS = new Set(['\u200C', '\u200D']);
const utf8Bytes = (text) => new TextEncoder().encode(text).length;

/** Cuts text to at most maxBytes of UTF-8 without splitting a character. */
export function truncateUtf8(text, maxBytes) {
  if (utf8Bytes(text) <= maxBytes) {
    return text;
  }
  let result = '';
  let used = 0;
  for (const { segment } of new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(text)) {
    const size = utf8Bytes(segment);
    if (used + size > maxBytes) {
      break;
    }
    result += segment;
    used += size;
  }
  return result;
}

/** Makes a page title safe to use as part of a file name. Returns '' when nothing usable remains. */
export function sanitizeTitle(title, maxBytes = MAX_TITLE_BYTES) {
  // Joiners at the edges join nothing, so they go too; joiners inside emoji stay.
  const trimEdges = (text) => text.replace(/^[\s.\u200C\u200D]+|[\s.\u200C\u200D]+$/gu, '');
  const cleaned = trimEdges(
    String(title ?? '')
      .normalize('NFC')
      .replace(UNSAFE_CHARS, (char) => (JOINERS.has(char) ? char : ' '))
      .replace(/\s+/gu, ' ')
  );
  const fit = (bytes) => trimEdges(truncateUtf8(cleaned, bytes));
  const safe = fit(maxBytes);
  // The "_" prefix must fit inside maxBytes too.
  return WINDOWS_RESERVED.test(safe.split('.')[0].trim()) ? `_${fit(maxBytes - 1)}` : safe;
}

const pad = (value) => String(value).padStart(2, '0');

/** Local time as "2026-12-17 09.05.03"; dots because Windows forbids colons. */
export function timestamp(date) {
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return `${day} ${pad(date.getHours())}.${pad(date.getMinutes())}.${pad(date.getSeconds())}`;
}

function hostname(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/** "<title> 2026-12-17 09.05.03.png", falling back to the host name, then "Screenshot". */
export function screenshotFilename({ title, url, date = new Date() }) {
  const name = sanitizeTitle(title) || sanitizeTitle(hostname(url)) || 'Screenshot';
  return `${name} ${timestamp(date)}.png`;
}
