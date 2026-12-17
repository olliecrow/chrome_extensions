# Webpage to Markdown Scraper Chrome Extension

Save the current page or a limited set of pages on the same site as one Markdown file. Page text stays in the browser.

## Load the extension

Use Chrome 116 or later. No build is required.

1. Open `chrome://extensions/`.
2. Enable **Developer mode**.
3. Click **Load unpacked**.
4. Select `extensions/llm_scraper` in the monorepo.

The install prompt does not ask for access to every site. Access is requested for the open site when you press Start.

## Usage

1. Open a normal http or https page.
2. Click the extension action and adjust options if needed.
3. Press Start and accept the site-access prompt.
4. Press Stop to cancel. Pages already captured are saved.
5. Press Copy Markdown after a run completes to copy the generated Markdown to the clipboard (available for outputs up to 2,000,000 characters).

Reopening the popup for a tab restores the current status, progress, failure count, recent logs, and Copy Markdown availability while a crawl is running or after it finishes.

### Options

- Crawl sub-pages. Off by default and never persisted. When it is on, the extension opens each link on this site. A link can change your account or log you out.
- Maximum pages, from 1 to 2000. Default 50.
- Maximum depth, from 0 to 20. Default 0 (unlimited). Limits how many link hops from the starting page are crawled.
- Concurrent tabs, from 1 to 15. Default 3.
- Delay between request starts, from 0 to 60000 ms. Default 0. A 150 ms gap still applies when the delay is 0.

## Output

The Markdown file contains these items.

- a table of contents with captured URLs
- one section per page with title, final page URL, and structured Markdown content (demoted headings, fenced code blocks, inline code, ordered and unordered lists, GFM tables, blockquotes, and resolved links)
- an optional `# Failed Pages` summary section listing URLs and failure reasons when one or more pages fail during a run

Static fetches capture HTML and `text/plain` responses using the response charset. A leading byte-order mark overrides that charset. HTTP 4xx/5xx responses are recorded as failures and skipped, except HTTP 403 and 406 which fall back to opening a background tab. Pages with no Content-Type use a tab. A page with no response charset uses a tab when its meta charset is invalid or names an encoding other than the one used to read the body. Hash routes keep their query and wait 600 ms after load for rendering. Pages that render later can still save incomplete text.

Download names use safe characters. If the first part of the domain is a reserved Windows device name, the extension adds a leading underscore. A filename rejection retries the same captured file as `scraped-pages.md`.

## Testing

Run both commands from the monorepo root.

- `npm test` runs the unit tests. Scraper tests in `extensions/llm_scraper/tests/` cover task state, page capture, Markdown conversion, the popup, utilities, and Chrome APIs.
- `npm run check` runs the repository checks.

After a browser change, reload the unpacked extension. Check the site permission prompt, single-page download, crawl, cancellation, and **Copy Markdown**.

## Privacy and permissions

- Scraping and Markdown generation happen locally in the browser. The extension has no analytics, remote collection, credentials, or hidden services.
- Permissions are `activeTab`, `downloads`, `offscreen`, and `scripting`. Host access is optional. Pressing Start requests the current site and its `www` pair over http and https.
- `downloads` saves the Markdown file. `offscreen` parses fetched pages and builds the file in a hidden extension page. `scripting` reads a page that needs a tab. `activeTab` lets the popup see the tab you opened it from.
- Stop saves the pages already captured.
- If the service worker restarts, the in-memory crawl is lost and the current tab can stay open. Start the crawl again.

## License

[Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0).
