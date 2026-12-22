# Full Page Screenshot to Clipboard

## Purpose and layout

- This Manifest V3 extension copies or downloads a PNG of the full page or the visible area.
- In `extensions/full_page_screenshot/`: `background.js` (module service worker) runs capture and delivery. Pure logic lives in `lib/`: `capture-plan.js` (clip and 120 Mpx budget), `settle.js` (layout settle and retry), `viewport-fit.js` (whether the debugger is needed), `restricted-url.js`, `filename.js`, `settings.js`. `copy.html`/`copy.js` is the fallback clipboard popup; `options.*` is the options page. Unit tests are `test/*.test.js`; real-Chromium E2E tests are `test/e2e/` (`png.mjs` is a streaming PNG reader for them).
- `manifest.json` is the source of truth for permissions.

## Product contracts

- A full-page job tries `captureFittingPage()` first: a page that fits the viewport in the active tab is captured with `captureVisibleTab`, with no debugger and no banner. Every other case, including any failure or doubt, falls through to `captureFullPage()` (`chrome.debugger`); the quick path must never fail a job. It has its own `watchTarget(tab, { stayActive: true })`, and it verifies the tab and measures the page before and after the capture. With `resolution: 'css'`, both paths give the CSS-pixel size. Chrome allows two `captureVisibleTab` calls per second; a third falls back to the debugger, so E2E tests must space them out.
- Over CDP, send only `Page.getLayoutMetrics` and `Page.captureScreenshot`, through the guarded `cdp()` helper. Never send `Runtime.*` or any method that reads or changes page content. `test/manifest.test.js` enforces this.
- Keep permissions exactly `debugger`, `activeTab`, `scripting`, `contextMenus`, `storage`, `downloads`. No host permissions, content scripts, `offscreen`, `tabs`, or `clipboardWrite`. No network calls.
- Always detach the debugger in `finally`. Check `restrictedReason()` before attaching and before the badge shows `…`.
- Clip coordinates are in zoomed pixels (CSS pixels × page zoom), and `clip.scale` is relative to `devicePixelRatio` (screen scale × zoom). This was measured in Chromium with page zoom and `--force-device-scale-factor`; the zoom E2E test guards it.
- Delivery order for copies: isolated-world `executeScript` clipboard write → `copy.html?job=<token>` action popup (port sender must be `copy.html` with no tab and the current job token; skipped over 56 MiB of base64; popup cleared on hand-over or after 5 s; one idempotent `finish()` ends each job) → `downloads.download` with a `data:` URL, confirmed through `downloads.onChanged`. A capture must never be lost silently. Only the newest copy job (`clipboardGeneration`) may write to the clipboard or open the popup, and the popup only while the job's tab is still active; an older job downloads instead.
- A job is canceled and its image discarded if the tab navigates, reloads, closes, or is replaced during capture, or (visible area) stops being active or leaves its window. `watchTarget()` starts before the job's first await.
- Remove the previous toast before every capture. Keep the toast's host element only under `Symbol.for('fullPageScreenshot.toast')` on the isolated world's `globalThis`; never find it by id or a named window property, which can return a page element.
- The service worker stops after 30 s without Chrome activity, so a wait on a timer alone must stay under that: popup copy 25 s, download confirmation 25 s (then reported as still saving, never as saved). Every `executeScript` call has a timeout (15 s, plus 1 s per 10 MiB of base64 for the clipboard write).
- `chrome.debugger.onDetach` aborts a full-page capture at once; every CDP command has a 30 s timeout.
- Filenames must stay valid on Windows, macOS, and Linux (reserved names, forbidden characters, 150-byte UTF-8 title cap).

## Development

- From the monorepo root: `npm run test:fullpage` (unit), `npx playwright test extensions/full_page_screenshot` (E2E), `npm run check` (all).
- The screen-scale E2E test needs a real `--force-device-scale-factor`; CDP device-metrics emulation does not change what `Page.captureScreenshot` renders.
- E2E tests start jobs with `globalThis.fullPageScreenshot.run(command)` in the service worker and pre-grant `<all_urls>`, because `captureVisibleTab` accepts only `activeTab` or `<all_urls>` and tests cannot click the toolbar.
- `icons/icon.svg` is the icon source. To change the icons, render it to `icon16/32/48/128.png` at exact size with a transparent background (for example, a Playwright page screenshot with `omitBackground: true`).
- Keep `README.md` current for behavior, permissions, limits, and the manual verification checklist.
