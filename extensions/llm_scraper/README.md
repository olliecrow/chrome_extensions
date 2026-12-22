# Webpage to Markdown Scraper Chrome Extension

Save the current page or a limited set of pages on the same site as one Markdown file. Page text stays in the browser.

## Load the extension

Use Chrome 116 or later. No build is required.

1. Open `chrome://extensions/`.
2. Enable **Developer mode**.
3. Click **Load unpacked**.
4. Select `extensions/llm_scraper` in the monorepo.

Single-page capture uses temporary access to the open tab. Only **Crawl sub-pages** requests access to the site.

## Usage

1. Open a normal http or https page.
2. Click the extension action and adjust options if needed.
3. Press **Start**. For a crawl, allow access to the site if Chrome asks.
4. Press Stop to cancel. Pages already captured are saved.
5. Press Copy Markdown after a run completes to copy the generated Markdown to the clipboard (available for outputs up to 2,000,000 characters).

If Chrome closes the popup during the permission prompt, grant access within 25 seconds to start the crawl automatically. Keep the original tab open at the same URL.

Reopen the popup to see status, progress, failures, recent logs, and copy availability. Closing the tab or changing its URL clears its saved summary and copyable text. The downloaded file and system clipboard remain unchanged.

Crawl settings are disabled until you select **Crawl sub-pages** and while a task runs. Use Tab to focus controls and the scrollable log. Status colors indicate progress, success, or failure independently of the site name.

### Options

- Crawl sub-pages. Off by default and never persisted. When it is on, the extension follows links on this site using your browser session. A link can change your account or log you out.
- Maximum pages, from 1 to 2000. Default 50.
- Maximum depth, from 0 to 20. Default 0 (unlimited). The starting page is depth 0. With a limit, the crawler finishes each depth before starting the next.
- Concurrent pages, from 1 to 15. Default 3.
- Delay between request starts, from 0 to 60000 ms. Default 0. Zero adds no wait. Increase the delay to reduce the request rate.

## Output

The Markdown file contains these items.

- a table of contents with captured URLs
- one section per page with title, final page URL, and structured Markdown content (demoted headings, fenced code blocks, inline code, ordered and unordered lists, GFM tables, blockquotes, and resolved links)
- an optional `# Failed Pages` summary section listing URLs and failure reasons when one or more pages fail during a run

The scraper reads the loaded starting tab first. If that fails, it tries the same capture methods as for linked pages. It uses Chrome's normal cache rules. It resolves links against the page URL or its first base URL and skips hidden and aria-hidden text. It does not collect crawl links in single-page mode or at the depth limit.

Static fetches capture HTML and `text/plain` responses using the response charset. A leading byte-order mark overrides that charset. HTTP 4xx/5xx responses are recorded as failures and skipped, except HTTP 403 and 406 which fall back to opening a background tab. Pages with no Content-Type use a tab. A page with no response charset uses a tab when its meta charset is invalid or names an encoding other than the one used to read the body. Plain text uses LF line endings. Hash routes keep their query. A new background tab for a hash route waits 600 ms after load for rendering. Pages that render later can still save incomplete text.

The scraper skips off-site destinations. Chrome can report a blocked redirect and a network failure with the same fetch error. The scraper records that failure without retrying in a tab.

For files up to 2 MiB of UTF-8 data, the service worker starts the download directly. Larger files use a temporary Blob URL. The extension releases it when Chrome reports completion or interruption, or after 25 seconds.

Download names use safe characters and up to 100 characters from the domain. If the first part of the domain is a reserved Windows device name, the extension adds a leading underscore. A filename rejection retries the same captured file as `scraped-pages.md`.

## Testing

Run these commands from the monorepo root.

- `npm test` runs the unit tests. Scraper tests in `extensions/llm_scraper/tests/` cover task state, page capture, Markdown conversion, the popup, utilities, and Chrome APIs.
- `npm run check` runs hygiene, lint, unit tests, and offline Chromium tests. The scraper tests cover the active tab, relative links, hidden text, redirects, a 15-page crawl, Stop, downloads, and the clipboard.
- `npm run format:check` checks formatting.

After a browser change, reload the unpacked extension. Check the site permission prompt, single-page download, crawl, cancellation, and **Copy Markdown**.

## Privacy and permissions

- Scraping and Markdown generation happen locally in the browser. The extension has no analytics, remote collection, credentials, or hidden services.
- Permissions are `activeTab`, `downloads`, `offscreen`, and `scripting`. Host access is optional. Starting a crawl requests the current site and its `www` pair over HTTP and HTTPS. Other subdomains stay outside the crawl.
- `downloads` saves the Markdown file. `offscreen` parses fetched HTML and prepares large downloads in a hidden extension page. `scripting` reads a page that needs a tab. `activeTab` grants temporary access to the tab you opened the extension from.
- The scraper strips embedded usernames and passwords from URL destinations, fallback titles, and redirect logs. Page text and query parameters can still contain private data.
- If the service worker restarts, the in-memory crawl is lost and the current tab can stay open. Start the crawl again.

## License

[Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0).
