# YouTube Transcript Copier

## Purpose and layout

- This Manifest V3 extension exports transcripts from supported YouTube tabs as Markdown or clipboard text.
- In `extensions/llm_youtube_transcripts/`, `background.js` handles tab selection, menus, progress, retries, and Markdown file downloads via `chrome.downloads`. `content.js` extracts and formats transcripts and writes to the clipboard. Shared URL and parsing code lives in `lib/`. Keep unit tests and fixtures in `test/`. Use `manifest.json` as the source for permissions.

## Product contracts

- Support standard watch, Shorts, embed, live, mobile watch, and `youtu.be` URLs only when they contain a valid 11-character video ID. Parse URLs and validate exact hosts; never use loose substring matching.
- Keep manifest host permissions aligned with the supported YouTube hosts, including bare `youtube.com`. Do not widen permissions without a concrete extraction need.
- Parse embedded YouTube JSON with string- and escape-aware boundaries. Search transcript parameters by shape across `ytInitialData` and `playerResponse`, not one brittle fixed path.
- Prefer the visible transcript panel, then try bounded YouTube data calls. Query searchable, modern, and legacy transcript panel IDs in that order. Preserve the tested timestamp variants and stop boundaries that prevent sidebar text from leaking into output.
- Preserve one-click batch export, context-menu single export/copy, per-video Markdown files, and metadata formatting unless an intentional user-visible change updates `README.md`. Transcript text stays in the browser. Caption requests are only a fallback when the visible panel is missing, empty, or incomplete.

## Development

- From the monorepo root, run `npm test` for unit tests and `npm run check` for repository checks.
- In `chrome://extensions/`, enable Developer mode and click Load unpacked. Select `extensions/llm_youtube_transcripts` directly.
- After browser changes, reload the extension and follow the manual checks in `README.md`. Check batch and single exports, clipboard text, the badge, and tab activation.
- Keep `README.md` current for behavior, permissions, supported URLs, and manual verification.
