import { expect, test } from '@playwright/test';
import { launchExtension } from '../../../../tools/ext-harness.mjs';

const ARTICLE_URL = 'https://example.com/article';
// Crawl asks for http and https on the bare and www hosts; pre-grant all four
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
    clipboard: true,
    fixtures: { [ARTICLE_URL]: { body: ARTICLE_HTML, contentType: 'text/html; charset=utf-8' } },
    grantHosts: SITE_ORIGINS,
  });
  const page = ext.context.pages()[0];
  await page.goto(ARTICLE_URL);

  // The active DOM differs from the static response.
  await page.locator('article').evaluate((article) => {
    const text = document.createElement('p');
    text.textContent = 'Added after page load';
    article.append(text);
  });
  const popup = await ext.openPopup(page);
  await expect(popup.locator('#maxDepth')).toBeDisabled();
  const start = popup.locator('#startButton');
  await expect(start).toBeEnabled();
  await start.click();

  // chrome.downloads hides the suggested name from Playwright; the popup status shows it.
  await expect(popup.locator('#status')).toHaveText(/^Scraping complete example\.com_.+\.md$/);
  const download = await ext.waitForDownload();
  expect(download.content).toContain('Offline Harness Article');
  expect(download.content).toContain('Added after page load');
  await popup.locator('#copyButton').click();
  await expect(popup.locator('#status')).toHaveText('Copied to clipboard');
  expect(await popup.evaluate(() => navigator.clipboard.readText())).toBe(download.content);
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
          paragraphs: [...page2Paragraphs, 'Read <a href="./guide">the linked guide</a>.'],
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
  expect(download.content).toContain('[the linked guide](<https://example.com/guide>)');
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

test('hidden-only pages do not create a download or copyable output', async () => {
  ext = await launchExtension('llm_scraper', {
    fixtures: {
      [ARTICLE_URL]: {
        body: '<main><section hidden>Private text</section><span aria-hidden="true">Secret</span></main>',
        contentType: 'text/html',
      },
    },
    grantHosts: SITE_ORIGINS,
  });
  const page = ext.context.pages()[0];
  await page.goto(ARTICLE_URL);
  const popup = await ext.openPopup(page);
  await popup.locator('#startButton').click();
  await expect(popup.locator('#status')).toHaveText('No pages saved');
  await expect(popup.locator('#copyButton')).toBeDisabled();
  await expect(popup.locator('#processed')).toHaveText('0');
  ext.assertClean();
});

test('a rejected cross-origin redirect is never retried in a tab', async () => {
  const redirect = 'https://example.com/redirect';
  const requests = [];
  ext = await launchExtension('llm_scraper', {
    fixtures: {
      [ARTICLE_URL]: {
        body: buildArticleHtml({
          title: 'Redirect test',
          paragraphs: PARAGRAPHS,
          links: [{ href: redirect, label: 'Redirect' }],
        }),
        contentType: 'text/html',
      },
    },
    grantHosts: SITE_ORIGINS,
  });
  await ext.context.route(redirect, (route) => {
    requests.push(route.request().isNavigationRequest());
    return route.fulfill({ status: 302, headers: { location: 'https://other.example/landed' } });
  });
  const page = ext.context.pages()[0];
  await page.goto(ARTICLE_URL);
  const popup = await ext.openPopup(page);
  await popup.locator('#crawlMode').check();
  await popup.locator('#startButton').click();
  await expect(popup.locator('#status')).toHaveText(/^Scraping complete/);
  await expect(popup.locator('#processed')).toHaveText('1');
  expect(requests).toEqual([false]);
  ext.assertClean();
});

test('15 pages with zero delay start faster than the old 150 ms spacing', async () => {
  const urls = Array.from({ length: 15 }, (_, index) => 'https://example.com/page-' + index);
  const fixtures = Object.fromEntries(
    urls.map((url, index) => [
      url,
      {
        body: buildArticleHtml({
          title: 'Article ' + index,
          paragraphs: PARAGRAPHS,
          links: index ? [] : urls.slice(1).map((href) => ({ href, label: href })),
        }),
        contentType: 'text/html',
      },
    ])
  );
  ext = await launchExtension('llm_scraper', { fixtures, grantHosts: SITE_ORIGINS });
  const page = ext.context.pages()[0];
  await page.goto(urls[0]);
  const starts = [];
  ext.context.on('request', (request) => {
    if (urls.includes(request.url())) starts.push(performance.now());
  });
  const popup = await ext.openPopup(page);
  await popup.locator('#crawlMode').check();
  await popup.locator('#delay').fill('0');
  await popup.locator('#startButton').click();
  await expect(popup.locator('#status')).toHaveText(/^Scraping complete/);
  await expect(popup.locator('#processed')).toHaveText('15');
  expect(starts).toHaveLength(14);
  expect(starts.at(-1) - starts[0]).toBeLessThan(1800);
  const download = await ext.waitForDownload();
  for (const url of urls) expect(download.content).toContain('**URL:** ' + url);
  ext.assertClean();
});

test('Stop cancels a delayed crawl and preserves the starting page', async () => {
  ext = await launchExtension('llm_scraper', {
    fixtures: { [ARTICLE_URL]: { body: ARTICLE_HTML, contentType: 'text/html' } },
    grantHosts: SITE_ORIGINS,
  });
  const page = ext.context.pages()[0];
  await page.goto(ARTICLE_URL);
  const popup = await ext.openPopup(page);
  await popup.locator('#crawlMode').check();
  await popup.locator('#delay').fill('60000');
  await popup.locator('#startButton').click();
  await expect(popup.locator('#processed')).toHaveText('1');
  await expect(popup.locator('#delay')).toBeDisabled();
  await popup.locator('#stopButton').click();
  await expect(popup.locator('#status')).toHaveText(/^Stopped\. Saved 1 page/);
  await expect(popup.locator('#delay')).toBeEnabled();
  const download = await ext.waitForDownload();
  expect(download.content).toContain(ARTICLE_URL);
  ext.assertClean();
});
