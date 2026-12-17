import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { launchExtension } from '../../../../tools/ext-harness.mjs';

const VIDEO_ID = 'dQw4w9WgXcQ';
const VIDEO_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;
// The fixture holds only transcript-panel markup. The extension needs a title,
// so the spec adds the <title> a real watch page has.
const WATCH_PAGE = fs
  .readFileSync(new URL('../fixtures/watch-modern.html', import.meta.url), 'utf8')
  .replace('<html>', '<html><head><title>Fixture Video - YouTube</title></head>');

let ext;

test.afterEach(async () => {
  await ext?.close();
});

test('toolbar click exports the open video transcript as Markdown', async () => {
  ext = await launchExtension('llm_youtube_transcripts', {
    fixtures: { [VIDEO_URL]: { body: WATCH_PAGE, contentType: 'text/html' } },
  });
  const page = ext.context.pages()[0];
  await page.goto(VIDEO_URL);

  // chrome.action.onClicked calls exportAllYouTubeTabs; call it the same way.
  await ext.sw.evaluate(() => exportAllYouTubeTabs());

  const download = await ext.waitForDownload();
  expect(download.filename).toMatch(/^YouTube-Fixture-Video-.*\.md$/);
  expect(download.content).toContain('Fixture Video');
  expect(download.content).toContain(VIDEO_URL);
  expect(download.content).toContain('Fixture sentence 1.');
  expect(download.content).toContain('Fixture sentence 9.');
  ext.assertClean();
});
