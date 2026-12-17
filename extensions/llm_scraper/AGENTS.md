# Webpage to Markdown Scraper

## Purpose and layout

- This Manifest V3 extension captures one page or a same-site crawl as Markdown.
- In `extensions/llm_scraper/`, keep the runtime in `src/` and unit tests in `tests/`. The extension version and permissions come from `manifest.json`. The local `package.json` enables ES modules. The monorepo root supplies dependencies and packaging tools.

## Product contracts

- Preserve popup behavior and the Markdown output structure unless a change is intentional and documented in `README.md`.
- Crawl only links on the starting page's site. The `www` host and the apex host are one site. Other subdomains stay out. Keep page limits, concurrency limits, delays, cancellation, and task state explicit and tested.
- The extension uses `activeTab`, `downloads`, `offscreen`, and `scripting`, plus optional host permissions. Read the loaded starting tab first. Request the current site only for an explicit crawl. Do not widen that grant. Keep permission documentation aligned with `manifest.json`.
- Defaults are single-page capture, 50 pages, 3 concurrent pages, unlimited depth, and zero added delay. Pace starts only for positive delays. Finish each depth before advancing in depth-limited crawls.
- Use the browser cache for fetches. Never retry an off-site redirect or an unverifiable fetch rejection in a tab. Reuse offscreen setup within each task.
- Keep the injected extractor self-contained. Use Readability's DOM serializer, resolve relative links before it rewrites them, and skip crawl discovery when no further links are needed. Preserve hidden-element filtering, LF line endings, and URL credential removal.
- Use a data URL up to 2 MiB of UTF-8 Markdown. Hold larger Blob URLs until download completion, interruption, or the 25-second timeout. Limit the filename domain to 100 characters.
- Bind summaries and copyable text to the original tab and URL. Invalidate both on URL change or close. Reset popup progress before sending Start. Use explicit status tones, keyboard focus indicators, a focusable log, and disabled crawl controls when inactive or running.
- Keep user data local to the browser and generated download. Do not add remote collection, analytics, credentials, or hidden network services.
- Keep generated builds and debug bundles out of the extension directory.

## Development

- From the monorepo root, run `npm test` for unit tests and `npm run check && npm run format:check` for repository checks. Keep Chromium regressions in `test/e2e/` offline. The harness opens the popup programmatically, so pre-grant fixture origins and test permission requests separately in unit tests.
- In `chrome://extensions/`, enable Developer mode and click Load unpacked. Select `extensions/llm_scraper` directly.
- After browser changes, reload the extension and test the popup, permissions, cancellation, crawl, clipboard, and Markdown download.
- Update `README.md` when behavior, permissions, setup, or tests change.
