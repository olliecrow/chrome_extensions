import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { launchExtension } from '../../../../tools/ext-harness.mjs';

const VIDEO_ID = 'dQw4w9WgXcQ';
const VIDEO_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;
const WATCH_FIXTURE = fs.readFileSync(
  new URL('../fixtures/watch-modern.html', import.meta.url),
  'utf8'
);

// The fixture holds only transcript-panel markup. The extension needs a title,
// so the spec adds the <title> a real watch page has.
function buildWatchPage(title, sentenceLabel = 'Fixture sentence') {
  return WATCH_FIXTURE.replace(
    '<html>',
    `<html><head><title>${title} - YouTube</title></head>`
  ).replaceAll('Fixture sentence', sentenceLabel);
}

const WATCH_PAGE = buildWatchPage('Fixture Video');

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

test('multi-tab batch export downloads Markdown for every open YouTube tab', async () => {
  const firstUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
  const secondUrl = 'https://www.youtube.com/watch?v=abcdefghijk';
  ext = await launchExtension('llm_youtube_transcripts', {
    fixtures: {
      [firstUrl]: {
        body: buildWatchPage('First Batch Video', 'Alpha sentence'),
        contentType: 'text/html; charset=utf-8',
      },
      [secondUrl]: {
        body: buildWatchPage('Second Batch Video', 'Beta sentence'),
        contentType: 'text/html; charset=utf-8',
      },
    },
  });

  const firstPage = ext.context.pages()[0];
  await firstPage.goto(firstUrl);
  const secondPage = await ext.context.newPage();
  await secondPage.goto(secondUrl);

  await ext.sw.evaluate(() => exportAllYouTubeTabs());

  const downloads = [await ext.waitForDownload(), await ext.waitForDownload()];
  const first = downloads.find((item) => /^YouTube-First-Batch-Video-.*\.md$/.test(item.filename));
  const second = downloads.find((item) =>
    /^YouTube-Second-Batch-Video-.*\.md$/.test(item.filename)
  );

  expect(first).toBeTruthy();
  expect(first.content).toContain('First Batch Video');
  expect(first.content).toContain(firstUrl);
  expect(first.content).toContain('Alpha sentence 1.');
  expect(first.content).toContain('Alpha sentence 9.');

  expect(second).toBeTruthy();
  expect(second.content).toContain('Second Batch Video');
  expect(second.content).toContain(secondUrl);
  expect(second.content).toContain('Beta sentence 1.');
  expect(second.content).toContain('Beta sentence 9.');
  ext.assertClean();
});

test('long Unicode CJK title exports cleanly within cross-platform filename byte limits', async () => {
  const cjkTitle = '日本語テスト動画解説字幕記録'.repeat(9); // 117 CJK chars (351 UTF-8 bytes)
  expect(cjkTitle.length).toBeGreaterThan(100);

  ext = await launchExtension('llm_youtube_transcripts', {
    fixtures: {
      [VIDEO_URL]: {
        body: buildWatchPage(cjkTitle),
        contentType: 'text/html; charset=utf-8',
      },
    },
  });
  const page = ext.context.pages()[0];
  await page.goto(VIDEO_URL);

  await ext.sw.evaluate(() => exportAllYouTubeTabs());

  const download = await ext.waitForDownload();
  expect(download.filename).toMatch(/^YouTube-.*\.md$/);
  expect(download.filename.isWellFormed()).toBe(true);
  expect(Buffer.byteLength(download.filename, 'utf8')).toBeLessThanOrEqual(255);
  expect(download.filename).toContain('日本語テスト動画解説字幕記録');
  expect(download.content).toContain(cjkTitle);
  expect(download.content).toContain(VIDEO_URL);
  expect(download.content).toContain('Fixture sentence 1.');
  ext.assertClean();
});

test('copy-current copies the formatted Markdown transcript to the clipboard', async () => {
  ext = await launchExtension('llm_youtube_transcripts', {
    fixtures: { [VIDEO_URL]: { body: WATCH_PAGE, contentType: 'text/html; charset=utf-8' } },
    clipboard: true,
  });
  const page = ext.context.pages()[0];
  await page.goto(VIDEO_URL);
  await page.bringToFront();

  await page.evaluate(() => navigator.clipboard.writeText(''));
  await ext.sw.evaluate(() => handleCommand('copy-current'));

  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain('Fixture Video');
  expect(copied).toContain(VIDEO_URL);
  expect(copied).toContain('Fixture sentence 1.');
  expect(copied).toContain('Fixture sentence 9.');
  ext.assertClean();
});
