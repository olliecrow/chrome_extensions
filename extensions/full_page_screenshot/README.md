# Full Page Screenshot to Clipboard

A Chrome extension that copies a screenshot of the whole page (or only the
visible area) to the clipboard as a PNG, or saves it as a file. Everything runs
in your browser; the extension makes no network requests.

## Load the extension

Use Chrome 140 or later. No build is required.

1. Open `chrome://extensions/`.
2. Enable **Developer mode**.
3. Click **Load unpacked**.
4. Select `extensions/full_page_screenshot` in the monorepo.
5. Pin the extension for quick access.

## Usage

| Do this                                                                                   | Result                                                                                    |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Click the toolbar button, or press **Alt+Shift+S** (**Option+Shift+S** on macOS)          | Runs the default action from Options: copy the full page (default), download it, or both. |
| Right-click the toolbar button → **Copy full page**                                       | Copies the full page.                                                                     |
| Right-click the toolbar button → **Copy visible area** (or the `copy-visible` shortcut)   | Copies only what is on screen. No debugger banner appears.                                |
| Right-click the toolbar button → **Download full page** (or the `download-full` shortcut) | Saves `<page title> <YYYY-MM-DD HH.MM.SS>.png` to your downloads folder.                  |

`copy-visible` and `download-full` have no default keys. Set them in
**Options → Change shortcuts** (`chrome://extensions/shortcuts`).

A page that fits inside the window is captured at once, with no banner. For a
page that scrolls, Chrome shows a banner during the capture that says the
extension "started debugging this browser". The extension detaches as soon as
the capture ends, and the banner closes.

The badge shows `…` while working and a red `!` when a capture fails. Hover the
button to read the reason. If the page navigates, closes, or (for a visible-area
capture) stops being the active tab during the capture, the extension discards
the image and shows `!`.

## How it works

1. **Page that fits the window.** The extension first measures the page. If the
   whole page is visible in the active tab, it captures the tab with
   `chrome.tabs.captureVisibleTab` and does not use the debugger. With the 1x
   option, it scales the image down to CSS pixels. It uses the debugger capture
   below instead when:
   - the page scrolls, shows a scrollbar, is pinch-zoomed, or cannot be measured;
   - the tab is in the background, or the page changes size during the capture;
   - the 1x option is on and the page is zoomed out so far that the screen has
     less than one pixel per CSS pixel;
   - you take more than two screenshots in one second, which is Chrome's limit
     for `captureVisibleTab`.
2. **Page that scrolls.** The extension attaches `chrome.debugger` to the tab,
   waits for the page size to settle (at least 200 ms, then checks every 50 ms
   for up to 1 s), and calls `Page.captureScreenshot` with
   `captureBeyondViewport`. If the page grows during the capture (for example,
   lazy-loaded content), it captures again, at most twice more. The scroll
   position does not change.
3. **Size limit.** Output stays under 120 megapixels. A larger page is scaled
   down, and the toast and button tooltip show the percentage, for example
   "Scaled to 81%".
4. **Copy.** The extension writes the PNG to the clipboard from the page's
   isolated script world. If the page blocks clipboard access (for example, with
   a `Permissions-Policy` header), a small extension popup opens, copies the
   image, and says "Screenshot copied to the clipboard." If that also fails, or
   the image is too large to send to the popup (over 56 MiB as base64), the PNG
   downloads instead, so a capture is never lost. The button tooltip then says
   so. Only the newest copy writes to the clipboard: if you start a second copy
   before the first one finishes, the first one is saved to Downloads instead.
5. **Feedback.** When the copy or download finishes, a short toast on the page
   says what happened, for example "Full page copied and saved" (unless turned
   off). A toast from an earlier capture is removed before the next capture, so
   it never appears in the image. If "copy and download" saves only one of the
   two, the tooltip says which part failed. If Chrome has not finished saving
   the file after 25 s, the toast and tooltip say "Download started (still
   saving)" instead of "saved".

The extension only sends `Page.getLayoutMetrics` and `Page.captureScreenshot`
over the debugger. It never runs script in the page through the debugger.

## Options

- **Toolbar button and Alt+Shift+S (Option+Shift+S on macOS):** Copy full
  page, Download full page, or Copy and download full page.
- **Full-page resolution:** Full device pixels (default; page zoom counts, so a
  page at 200% gives a 2x image) or 1x CSS pixels. Visible-area captures always
  use device pixels.
- **Feedback:** Show or hide the on-page toast after a copy or download. The
  toast respects "reduce motion".
- **Change shortcuts:** Opens `chrome://extensions/shortcuts`.

Settings sync with your Chrome profile (`chrome.storage.sync`).

## Permissions

| Permission     | Why                                                                              |
| -------------- | -------------------------------------------------------------------------------- |
| `debugger`     | Captures pages that scroll, with `Page.captureScreenshot`.                       |
| `activeTab`    | Access to the current tab only after you click, use a shortcut, or use the menu. |
| `scripting`    | Measures the page, writes to the clipboard, and shows the toast in the tab.      |
| `contextMenus` | The toolbar-button right-click menu.                                             |
| `storage`      | Saves your options.                                                              |
| `downloads`    | Saves PNG files, and the fallback when the clipboard is not available.           |

No host permissions, no content scripts, and no network access.

## Limits

- The extension does not capture `chrome://` and other browser pages, other
  extensions, the Chrome Web Store, or `view-source:` pages, because Chrome
  blocks extensions there. It refuses them before it attaches the debugger. The
  badge shows `!` and the tooltip gives the reason.
- `file://` pages need **Allow access to file URLs** on the extension's details
  page.
- The page renders once at full height, so elements fixed to the viewport
  (sticky headers, chat buttons) appear once, where they are at the current
  scroll position, not on every screen.
- Chromium renders the whole page in one tall frame for the capture. Heights
  set in `vh` units can grow with that frame, so such a page can come out
  taller than it looks. A right-to-left page that also scrolls sideways can
  come out with the wrong width or height.
- Very large pages take longer: a 108-megapixel page with no flat areas (a
  325 MB PNG) took about 23 s to download and 33 s to copy in tests.

## Development

From the monorepo root:

```bash
npm run test:fullpage                                   # unit tests
npx playwright test extensions/full_page_screenshot     # real-Chromium E2E tests
npm run check                                           # everything
```

## Manual verification checklist

Automated tests run headless Chromium on Linux. Before a release, check these on
real Chrome on each platform: macOS (Retina screen), Windows (125% or 150%
display scaling), and Linux.

1. Load the unpacked extension. Confirm the icon is sharp in the toolbar and on
   `chrome://extensions/`.
2. Open a long article. Scroll to the middle. Press **Alt+Shift+S**
   (**Option+Shift+S** on macOS). Confirm the toast says "Full page copied", the
   debugger banner opens and closes, and the scroll position does not change.
3. Paste into an image editor or document. Confirm the image shows the whole
   page from top to bottom, with no repeated sections, at the screen's full
   resolution (on Retina or 150% scaling: about 2x or 1.5x the CSS width).
4. Set **Full-page resolution** to 1x. Capture again. Confirm the image width
   equals the page's CSS width.
5. Right-click the button → **Download full page**. Confirm the file name is
   `<title> <date time>.png` and opens in the system image viewer. On Windows,
   also try a page titled `CON` or with `:` and `?` in the title.
6. Right-click the button → **Copy visible area**. Confirm no debugger banner
   appears and the pasted image matches the screen.
7. Open a short page that does not scroll (for example, `https://example.com`).
   Copy the full page. Confirm no debugger banner appears and the pasted image
   shows the whole page. On Retina or 150% scaling, repeat with the 1x option
   and confirm the image width equals the page's CSS width.
8. Open a page that blocks clipboard access (for example, a page sent with
   `Permissions-Policy: clipboard-write=()`). Copy the full page. Confirm the
   small popup says "Screenshot copied to the clipboard." and the paste works.
9. Open `chrome://settings` and click the button. Confirm the red `!` badge and
   the tooltip reason.
10. Turn off the toast in Options. Copy again. Confirm no toast appears. Turn it
   back on and download the full page. Confirm the toast says "Full page saved".
11. Turn on "reduce motion" in the OS. Confirm the toast appears without
    sliding.
12. Clipboard checks by platform: macOS — paste into Preview (**File → New from
    Clipboard**); Windows — paste into Paint or Word; Linux — paste into GIMP or
    LibreOffice under both X11 and Wayland.
