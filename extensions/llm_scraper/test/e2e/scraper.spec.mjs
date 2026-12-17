import { expect, test } from '@playwright/test';
import { launchExtension } from '../../../../tools/ext-harness.mjs';

const ARTICLE_URL = 'https://example.com/article';
// Start asks for http and https on the bare and www hosts; pre-grant all four
// so chrome.permissions.request resolves without a prompt.
function siteOrigins(domain) {
  return [domain, `www.${domain}`].flatMap((host) => [`http://${host}/*`, `https://${host}/*`]);
}
const SITE_ORIGINS = siteOrigins('example.com');
const PARAGRAPHS = [
  'Harness fixture paragraph one explains why offline browser tests give stable results for Chrome extensions.',
  'Harness fixture paragraph two describes how the scraper reads the active tab and turns the article into Markdown.',
  'Harness fixture paragraph three checks that readable body text survives extraction without menus or footers.',
  'Harness fixture paragraph four adds enough length for the readability step to treat this page as an article.',
];

function buildArticleHtml({ title, paragraphs, links = [{ href: '/', label: 'Home' }] }) {
  const navLinks = links.map(({ href, label }) => `<a href="${href}">${label}</a>`).join(' ');
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${title}</title></head>
<body>
  <nav>${navLinks}</nav>
  <main><article>
    <h1>${title}</h1>
    ${paragraphs.map((text) => `<p>${text}</p>`).join('\n    ')}
  </article></main>
  <footer>Fixture footer</footer>
</body>
</html>`;
}

const ARTICLE_HTML = buildArticleHtml({
  title: 'Offline Harness Article',
  paragraphs: PARAGRAPHS,
});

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

test('multi-page crawl collects linked same-site pages with TOC and skips external domains', async () => {
  const startUrl = 'https://example.com/start';
  const page2Url = 'https://example.com/page-2';
  const page3Url = 'https://example.com/page-3';
  const externalUrl = 'https://other.example/skip';

  const startParagraphs = [
    'Start page paragraph one introduces the multi-page offline crawl test fixture for the scraper extension.',
    'Start page paragraph two links to two additional same-site pages and one external page that must be skipped.',
    'Start page paragraph three provides extra body length so readability extracts the full article reliably.',
  ];
  const page2Paragraphs = [
    'Second page paragraph one verifies that the crawler follows internal links discovered on the starting page.',
    'Second page paragraph two contains unique body text confirming page two survived readability extraction.',
    'Second page paragraph three ensures sufficient article length for clean Markdown conversion.',
  ];
  const page3Paragraphs = [
    'Third page paragraph one verifies that sibling internal links are crawled and merged into one document.',
    'Third page paragraph two holds distinct content confirming page three appears in the final Markdown.',
    'Third page paragraph three adds length so readability recognizes this fixture as a complete article.',
  ];

  ext = await launchExtension('llm_scraper', {
    fixtures: {
      [startUrl]: {
        body: buildArticleHtml({
          title: 'Crawl Start Page',
          paragraphs: startParagraphs,
          links: [
            { href: '/page-2', label: 'Page Two' },
            { href: '/page-3', label: 'Page Three' },
            { href: externalUrl, label: 'External Skip' },
          ],
        }),
        contentType: 'text/html; charset=utf-8',
      },
      [page2Url]: {
        body: buildArticleHtml({
          title: 'Crawl Second Page',
          paragraphs: page2Paragraphs,
          links: [{ href: '/start', label: 'Back to Start' }],
        }),
        contentType: 'text/html; charset=utf-8',
      },
      [page3Url]: {
        body: buildArticleHtml({
          title: 'Crawl Third Page',
          paragraphs: page3Paragraphs,
          links: [{ href: '/start', label: 'Back to Start' }],
        }),
        contentType: 'text/html; charset=utf-8',
      },
    },
    grantHosts: SITE_ORIGINS,
  });

  const page = ext.context.pages()[0];
  await page.goto(startUrl);

  const popup = await ext.openPopup(page);
  await popup.locator('#crawlMode').check();
  await popup.locator('#maxDepth').fill('1');
  const start = popup.locator('#startButton');
  await expect(start).toBeEnabled();
  await start.click();

  await expect(popup.locator('#status')).toHaveText(/^Scraping complete example\.com_.+\.md$/, {
    timeout: 15_000,
  });
  await expect(popup.locator('#processed')).toHaveText('3');
  await expect(popup.locator('#failed')).toHaveText('0');

  const download = await ext.waitForDownload();
  expect(download.content).toContain('# Table of Contents');
  expect(download.content).toContain(`[Crawl Start Page](<${startUrl}>)`);
  expect(download.content).toContain(`[Crawl Second Page](<${page2Url}>)`);
  expect(download.content).toContain(`[Crawl Third Page](<${page3Url}>)`);
  for (const text of [...startParagraphs, ...page2Paragraphs, ...page3Paragraphs]) {
    expect(download.content).toContain(text);
  }
  expect(download.content).not.toContain('other.example');
  expect(download.content).not.toContain('/skip');
  ext.assertClean();
});

test('Windows reserved-name hostname downloads with prefixed safe filename', async () => {
  const reservedUrl = 'https://con.example/article';
  ext = await launchExtension('llm_scraper', {
    fixtures: {
      [reservedUrl]: {
        body: buildArticleHtml({
          title: 'Reserved Hostname Article',
          paragraphs: PARAGRAPHS,
        }),
        contentType: 'text/html; charset=utf-8',
      },
    },
    grantHosts: siteOrigins('con.example'),
  });

  const page = ext.context.pages()[0];
  await page.goto(reservedUrl);

  const popup = await ext.openPopup(page);
  const start = popup.locator('#startButton');
  await expect(start).toBeEnabled();
  await start.click();

  await expect(popup.locator('#status')).toHaveText(/^Scraping complete _con\.example_.+\.md$/);
  const download = await ext.waitForDownload();
  expect(download.content).toContain('Reserved Hostname Article');
  expect(download.content).toContain(reservedUrl);
  for (const text of PARAGRAPHS) expect(download.content).toContain(text);
  ext.assertClean();
});
