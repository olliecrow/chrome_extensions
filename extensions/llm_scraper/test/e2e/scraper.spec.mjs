import { expect, test } from '@playwright/test';
import { launchExtension } from '../../../../tools/ext-harness.mjs';

const ARTICLE_URL = 'https://example.com/article';
// Start asks for http and https on the bare and www hosts; pre-grant all four
// so chrome.permissions.request resolves without a prompt.
const SITE_ORIGINS = ['example.com', 'www.example.com'].flatMap((host) => [
  `http://${host}/*`,
  `https://${host}/*`,
]);
const PARAGRAPHS = [
  'Harness fixture paragraph one explains why offline browser tests give stable results for Chrome extensions.',
  'Harness fixture paragraph two describes how the scraper reads the active tab and turns the article into Markdown.',
  'Harness fixture paragraph three checks that readable body text survives extraction without menus or footers.',
  'Harness fixture paragraph four adds enough length for the readability step to treat this page as an article.',
];
const ARTICLE_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Offline Harness Article</title></head>
<body>
  <nav><a href="/">Home</a></nav>
  <main><article>
    <h1>Offline Harness Article</h1>
    ${PARAGRAPHS.map((text) => `<p>${text}</p>`).join('\n    ')}
  </article></main>
  <footer>Fixture footer</footer>
</body>
</html>`;

let ext;

test.afterEach(async () => {
  await ext?.close();
});

test('single-page scrape downloads the active article as Markdown', async () => {
  ext = await launchExtension('llm_scraper', {
    fixtures: { [ARTICLE_URL]: { body: ARTICLE_HTML, contentType: 'text/html; charset=utf-8' } },
    grantHosts: SITE_ORIGINS,
  });
  const page = ext.context.pages()[0];
  await page.goto(ARTICLE_URL);

  const popup = await ext.openPopup(page);
  const start = popup.locator('#startButton');
  await expect(start).toBeEnabled();
  await start.click();

  // chrome.downloads hides the suggested name from Playwright; the popup status shows it.
  await expect(popup.locator('#status')).toHaveText(/^Scraping complete example\.com_.+\.md$/);
  const download = await ext.waitForDownload();
  expect(download.content).toContain('Offline Harness Article');
  expect(download.content).toContain(ARTICLE_URL);
  for (const text of PARAGRAPHS) expect(download.content).toContain(text);
  ext.assertClean();
});
