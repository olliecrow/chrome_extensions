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

for (const api of ['default clipboard handling', 'execCommand']) {
  test(`copy-current copies the formatted transcript via ${api}`, async () => {
    ext = await launchExtension('llm_youtube_transcripts', {
      fixtures: { [VIDEO_URL]: { body: WATCH_PAGE, contentType: 'text/html; charset=utf-8' } },
    });
    const page = ext.context.pages()[0];
    await page.goto(VIDEO_URL);
    await page.bringToFront();

    if (api === 'execCommand') {
      // Playwright gives evaluate() a user gesture. Let it expire before native copy.
      await ext.sw.evaluate(async () => {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => {
            navigator.clipboard.writeText = async () => {
              while (navigator.userActivation.isActive) {
                await new Promise(resolve => setTimeout(resolve, 100));
              }
              throw new Error('Async clipboard unavailable');
            };
            document.addEventListener('copy', () => {
              document.documentElement.dataset.copyGesture = String(navigator.userActivation.isActive);
            });
          },
        });
      });
    }
    await ext.sw.evaluate(() => handleCommand('copy-current'));
    if (api === 'execCommand') {
      expect(await page.locator('html').getAttribute('data-copy-gesture')).toBe('false');
    }

    await ext.context.grantPermissions(['clipboard-read']);
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toContain('Fixture Video');
    expect(copied).toContain(VIDEO_URL);
    expect(copied).toContain('Fixture sentence 1.');
    expect(copied).toContain('Fixture sentence 9.');
    ext.assertClean();
  });
}

for (const host of ['m.youtube.com', 'youtube.com']) {
  test(`transcript requests stay on ${host} and fall back to TimedText`, async () => {
    const origin = `https://${host}`;
    const video = `${origin}/watch?v=${VIDEO_ID}`;
    const innertube = `${origin}/youtubei/v1/get_transcript?key=fixture`;
    const timedText = `${origin}/api/timedtext?lang=en&v=${VIDEO_ID}`;
    const body = `<html lang="en"><title>(9+) C++ &lt;vector&gt; vs &lt;list&gt; - YouTube</title>
      <script>
        window.config = {"INNERTUBE_API_KEY":"fixture","INNERTUBE_CONTEXT":{"client":{"hl":"en"}}};
        var ytInitialData = {"getTranscriptEndpoint":{"params":"fixture"}};
      </script></html>`;
    ext = await launchExtension('llm_youtube_transcripts', {
      fixtures: {
        [video]: { body, contentType: 'text/html' },
        [innertube]: { body: '{}', contentType: 'application/json' },
        [timedText]: { body: '<transcript><text>Same-origin cue</text></transcript>', contentType: 'text/xml' },
      },
    });
    const requests = [];
    const page = ext.context.pages()[0];
    page.on('request', request => requests.push(request.url()));
    await page.goto(video);
    await ext.sw.evaluate(() => handleCommand('export-current'));
    const download = await ext.waitForDownload();
    expect(requests).toContain(innertube);
    expect(requests).toContain(timedText);
    expect(download.filename).toMatch(/^YouTube-C\+\+-vector-vs-list-/);
    expect(download.content).toContain('C++ <vector> vs <list>');
    expect(download.content).toContain('Same-origin cue');
    ext.assertClean();
  });
}
