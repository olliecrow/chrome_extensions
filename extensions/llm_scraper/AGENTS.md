# Webpage to Markdown Scraper

## Purpose and layout

- This Manifest V3 extension captures one page or a same-site crawl as Markdown.
- In `extensions/llm_scraper/`, keep the runtime in `src/` and unit tests in `tests/`. The extension version and permissions come from `manifest.json`. The local `package.json` enables ES modules. The monorepo root supplies dependencies and packaging tools.

## Product contracts

- Preserve popup behavior and the Markdown output structure unless a change is intentional and documented in `README.md`.
- Crawl only links on the starting page's site. The `www` host and the apex host are one site. Other subdomains stay out. Keep page limits, concurrency limits, delays, cancellation, and task state explicit and tested.
- The extension uses `activeTab`, `downloads`, `offscreen`, and `scripting`, plus optional host permissions. It requests the current site when the user presses Start. Do not widen that grant. Keep permission documentation aligned with `manifest.json`.
- Defaults are single-page capture, 50 pages, and 3 concurrent tabs. A crawl is opt-in.
- Keep user data local to the browser and generated download. Do not add remote collection, analytics, credentials, or hidden network services.
- Keep generated builds and debug bundles out of the extension directory.

## Development

- From the monorepo root, run `npm test` for unit tests and `npm run check` for repository checks.
- In `chrome://extensions/`, enable Developer mode and click Load unpacked. Select `extensions/llm_scraper` directly.
- After browser changes, reload the extension and test the popup, permissions, cancellation, crawl, clipboard, and Markdown download.
- Update `README.md` when behavior, permissions, setup, or tests change.
