# Chrome Extensions

A collection of local-first Manifest V3 Chrome extensions for capturing web content as Markdown and screenshots.

## Extensions

| Extension | Directory | Description | Key Permissions |
| --- | --- | --- | --- |
| Webpage to Markdown Scraper | `extensions/llm_scraper` | Captures the current page or a same-site crawl into a single structured Markdown file. | `activeTab`, `downloads`, `offscreen`, `scripting`, optional `http(s)://*/*` (requested per site) |
| YouTube Transcript Copier | `extensions/llm_youtube_transcripts` | Exports transcripts from one or all open YouTube tabs as Markdown or copies to the clipboard. | `scripting`, `contextMenus`, `clipboardWrite`, `downloads`, YouTube host permissions only |
| Full Page Screenshot to Clipboard | `extensions/full_page_screenshot` | Copies or downloads a PNG of the full page or the visible area, with popup and download fallbacks. | `debugger`, `activeTab`, `scripting`, `contextMenus`, `storage`, `downloads`; no host permissions |

## Install One, a Few, or All Extensions

Every folder under `extensions/` is ready to load directly into Chrome (no build step required) on macOS, Linux, and Windows. Requires Chrome 116+ for `llm_scraper`, Chrome 120+ for `llm_youtube_transcripts`, and Chrome 140+ for `full_page_screenshot`.

### 1. Get the repository

Clone it (recommended, so updating is one `git pull`):

```bash
git clone https://github.com/olliecrow/chrome_extensions.git
```

Or click **Code → Download ZIP** on GitHub and unzip it anywhere permanent on your computer.

### 2. Load the extensions you want in Chrome

1. Open `chrome://extensions/` in Chrome.
2. Turn on **Developer mode** (top-right toggle).
3. Click **Load unpacked**.
4. Choose the folder for the extension you want:
   - **Full Page Screenshot to Clipboard:** `extensions/full_page_screenshot`
   - **Webpage to Markdown Scraper:** `extensions/llm_scraper`
   - **YouTube Transcript Copier:** `extensions/llm_youtube_transcripts`
5. **Want more than one (or all of them)?** Click **Load unpacked** again and select each additional folder under `extensions/`. Each extension is completely independent — install only the ones you want.
6. *(Optional)* Click the puzzle-piece **Extensions** icon in Chrome's toolbar and click the **pin** icon next to each extension for one-click access.

### 3. Use each extension

- **Full Page Screenshot to Clipboard:** Click the toolbar icon (or press `Alt+Shift+S`) to capture the entire scrollable page (full width and height) straight to your clipboard. Right-click the icon for **Download full page**, **Copy visible area**, or **Options** (default action, Full vs 1× resolution, on-page message, and custom shortcut).
- **Webpage to Markdown Scraper:** Open any webpage, click the toolbar icon, choose single page or same-site crawl, and click **Start** to download a clean Markdown file.
- **YouTube Transcript Copier:** Open one or more YouTube video tabs and click the toolbar icon to export all open YouTube transcripts as Markdown files. Right-click a YouTube page (or set shortcuts at `chrome://extensions/shortcuts`) to export or copy only the current video.

### Updating later

Run `git pull` in your cloned folder, then click the **Reload** (`↻`) button on each extension at `chrome://extensions/`.

## Privacy

All content extraction, Markdown generation, and screenshot capture run locally in your browser. Extensions in this repository include no analytics, telemetry, remote collection, credentials, or hidden network services.

## Development Quickstart

Requires Node.js 22 or newer (CI uses Node.js 24).

```bash
npm ci --ignore-scripts
npm run hooks
npm run check
```

For browser E2E tests (`npm run e2e` / `npm run check`), install Playwright Chromium once with `npx playwright install chromium`. Run `npm run package` to build release ZIPs under `dist/`.

## License

Apache-2.0. See [LICENSE](LICENSE).
