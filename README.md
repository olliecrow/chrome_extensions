# Chrome Extensions

A collection of local-first Manifest V3 Chrome extensions for capturing web content and transcripts as Markdown.

## Extensions

| Extension | Directory | Description | Key Permissions |
| --- | --- | --- | --- |
| Webpage Scraper | `extensions/llm_scraper` | Captures the current page or a same-site crawl into a single structured Markdown file. | `activeTab`, `downloads`, `offscreen`, `scripting`, optional `http(s)://*/*` (requested per site) |
| YouTube Transcript Copier | `extensions/llm_youtube_transcripts` | Exports transcripts from one or all open YouTube tabs as Markdown or copies to the clipboard. | `scripting`, `contextMenus`, YouTube host permissions only |

## Install Unpacked in Chrome

1. Open `chrome://extensions/` in Chrome.
2. Turn on **Developer mode**.
3. Click **Load unpacked**.
4. Select the extension folder (`extensions/llm_scraper` or `extensions/llm_youtube_transcripts`).

## Privacy

All content extraction and Markdown generation run locally in your browser. Extensions in this repository include no analytics, telemetry, remote collection, credentials, or hidden network services.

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
