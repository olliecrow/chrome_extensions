# YouTube Transcript Copier

A Chrome extension that exports transcripts from open YouTube tabs as Markdown
files or copies the current transcript to the clipboard.

## Load the extension

Use Chrome 120 or later. No build is required.

1. Open `chrome://extensions/`.
2. Enable **Developer mode**.
3. Click **Load unpacked**.
4. Select `extensions/llm_youtube_transcripts` in the monorepo.
5. Pin the extension for quick access.

## Features

- Batch export for all open YouTube tabs with automatic duplicate-video deduplication (prefers active, loaded tabs per 11-character video ID).
- Live progress badge (`done/total`) during batch export and a multi-line summary tooltip showing exported count, skipped duplicates, and up to 3 failed tab titles and reasons (`+N more`).
- Right click menu on the extension icon for Export This Tab Transcript (Markdown), Copy This Tab Transcript to Clipboard, and Export All Open YouTube Transcripts.
- Page right click context menu on supported YouTube hosts to export or copy the current video's transcript directly from the page.
- Optional keyboard shortcuts configurable in `chrome://extensions/shortcuts` (no forced default keys).
- Automatic tab switching when needed so extraction can run, restoring previously active tabs afterward.
- Transcript text stays in the browser and is written to a local file or the clipboard.
  The visible transcript panel is read first. Caption and transcript requests run
  only when that panel is missing, empty, or incomplete. They use the open YouTube session and do not
  send the transcript to another server.
- Multiple extraction paths for better reliability, including page-language and manual-caption preference across up to 3 ranked caption tracks.
- Markdown output with metadata like title, channel, and links.
- Coverage for standard videos, Shorts, and common YouTube URL formats.

## Supported URLs

- `/watch?v=VIDEO_ID`, `/shorts/VIDEO_ID`, `/embed/VIDEO_ID`, and `/live/VIDEO_ID` on
  `youtube.com`, `www.youtube.com`, or `m.youtube.com`
- `https://youtu.be/VIDEO_ID`

Each `VIDEO_ID` must be an 11-character YouTube video ID.

## Usage

### Export all open YouTube tabs

1. Open the videos you want in separate tabs.
2. Left click the extension icon, right click the icon and choose Export All Open YouTube Transcripts, or trigger your configured `export-all` shortcut.
3. Duplicate tabs pointing to the same video ID are deduplicated automatically (preferring active, loaded tabs).
4. The extension processes up to three loaded tabs at once. It then activates discarded or loading tabs and retries eligible failures one tab at a time. It skips retries for changed videos, output errors, confirmed missing captions, and caption rate limits.
5. If the extension switches tabs, it tries to restore the original active tab in each open window. This can override a tab selection you made during the export.
6. Badge text shows live progress (`done/total` when 4 characters or fewer, otherwise the completed count). A second click keeps the progress badge on the original tab. On another tab it shows a brief busy badge (`⏳`).
7. When finished, the badge color indicates outcome (green when all succeed, orange on partial failure, red when none succeed), and the tooltip lists the exported count, skipped duplicates (if any), and up to 3 failed tab titles and reasons (`+N more`).

### Export only the current tab as Markdown

1. Open the target YouTube tab.
2. Right click the extension icon and choose Export This Tab Transcript (Markdown), right click on the YouTube page and choose Export YouTube Transcript (Markdown), or trigger your configured `export-current` shortcut.

### Copy current tab transcript to clipboard

1. Open the target YouTube tab.
2. Right click the extension icon and choose Copy This Tab Transcript to Clipboard, right click on the YouTube page and choose Copy YouTube Transcript to Clipboard, or trigger your configured `copy-current` shortcut.

### Keyboard shortcuts (optional)

No default key bindings are forced. To bind any command, open `chrome://extensions/shortcuts` and assign keys for:

- `export-current`: Export current YouTube tab transcript (Markdown)
- `copy-current`: Copy current YouTube tab transcript to clipboard
- `export-all`: Export all open YouTube tab transcripts

## Output format

Downloads use `YouTube-<title>-YYYY-MM-DD-HH-MM-SS.md` with the export time in UTC. Spaces and invalid filename characters become hyphens.

Each export includes key metadata, then transcript text. The video title in the filename is limited to 100 Unicode code points and 180 UTF-8 bytes to leave space for the timestamp and download suffix.

```text
Video Title
Channel Name
Publication Date
Video Description
https://www.youtube.com/watch?v=VIDEO_ID
https://www.youtube.com/channel/CHANNEL_ID

Transcript text
```

## Permissions

The manifest requests only these permissions.

- `scripting`, to inject content script during extraction
- `clipboardWrite`, to copy a transcript after a menu or shortcut command. The extension does not read the clipboard.
- `contextMenus`, to power extension-icon and YouTube-page right click menu actions
- `downloads`, to save exported Markdown files directly through Chrome without triggering per-tab multiple-download prompts

Host permissions are limited to the YouTube hosts `youtube.com`, `www.youtube.com`, `m.youtube.com`, and `youtu.be`.
The extension only starts extraction for supported video URLs on those hosts.
No storage permission is used.

## Limitations

- A video must have a transcript that YouTube makes available.
- If a network request times out and no fallback succeeds, the error asks you to check your connection and retry.
- The visible transcript panel is tried first. Caption-track fallback ranks tracks matching the page language and prefers manual tracks over auto-generated ones, trying up to 3 candidates before falling back further (stopping immediately on HTTP 429 or network timeout).
- After HTTP 429 on a caption track, the extension skips further TimedText requests. It can still use the transcript API or visible text.
- The extension finds the transcript button by its position in the description section on non-English pages. It also checks English button labels. Some layouts lack both.
- Embed pages can have no transcript UI.
- Chrome can stop a batch that runs longer than 5 minutes.
- If an export opens the transcript panel, it then clicks that panel's own Close (or legacy Close transcript) control, falling back structurally to the panel's `#visibility-button button` control on non-English pages. A panel that was already open stays open.
- YouTube page changes can temporarily break one or more extraction paths.

## Testing

Run both commands from the monorepo root.

- `npm test` runs the unit tests. Tests in `extensions/llm_youtube_transcripts/test/` cover URL handling, transcript parsing, publication dates across time zones, and export behavior.
- `npm run check` runs the repository checks.

### Manual Chrome checks

Sample videos.

- https://www.youtube.com/watch?v=kxpbdFMgPJ4
- https://www.youtube.com/watch?v=hzA0sE7GVcU
- https://www.youtube.com/watch?v=E6QjMPa3KcM

Suggested flow.

1. Load one video and test each extension-icon context menu action (Export This Tab, Copy This Tab, Export All) and each YouTube page right-click menu action.
2. Assign optional shortcuts in `chrome://extensions/shortcuts` and verify `export-current`, `copy-current`, and `export-all`.
3. Open all sample videos and one duplicate tab. Run batch export. Verify deduplication, live progress badge, and summary tooltip (exported count, skipped duplicates, and failure reasons if any tab fails).
4. Verify downloaded files include metadata and multiline transcripts.
5. Spot check clipboard output for formatting and verify page scroll does not jump.
6. Confirm the summary tooltip remains for 10 seconds and that panels opened by the extension close afterward (including on non-English YouTube UIs).
7. Navigate between videos without reloading. Confirm that the output matches the current video.
