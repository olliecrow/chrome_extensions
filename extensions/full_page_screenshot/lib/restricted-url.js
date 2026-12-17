// Chrome blocks extensions from capturing browser pages, other extensions,
// and the Chrome Web Store. Check first, so the debugger never attaches there.
const CAPTURABLE_PROTOCOLS = new Set(['http:', 'https:', 'file:']);
const WEB_STORE = [
  { host: 'chromewebstore.google.com', path: '/' },
  { host: 'chrome.google.com', path: '/webstore' },
];

/**
 * @param {string|undefined} url
 * @returns {string|null} Why the page cannot be captured, or null when it can.
 */
export function restrictedReason(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    // Chrome hides the address of pages the extension may not access.
    return (
      'This page cannot be captured. Chrome does not allow extensions to capture browser ' +
      'pages, the Chrome Web Store, or other extensions, or file:// pages unless ' +
      '"Allow access to file URLs" is on for this extension.'
    );
  }
  if (!CAPTURABLE_PROTOCOLS.has(parsed.protocol)) {
    return `Chrome does not allow extensions to capture ${parsed.protocol} pages.`;
  }
  const host = parsed.hostname.toLowerCase();
  if (WEB_STORE.some((store) => host === store.host && parsed.pathname.startsWith(store.path))) {
    return 'Chrome does not allow extensions to capture the Chrome Web Store.';
  }
  return null;
}
