#!/usr/bin/env node
// Launches one unpacked MV3 extension in Playwright Chromium with offline
// fixtures, log capture, and download capture. Import it from specs, or run it
// directly as a CLI (see usage below).
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';

export const EXTENSIONS_DIR = fileURLToPath(new URL('../extensions/', import.meta.url));
const SW_TIMEOUT_MS = 5_000;
const LOCAL_SCHEMES = ['chrome-extension:', 'data:', 'blob:', 'about:'];
// Real DNS fails for every host, so a request that escapes routing still cannot go online.
const OFFLINE_DNS = '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A workerless extension has no worker URL. This profile loads only one unpacked extension.
async function workerlessExtensionId(context, name) {
  const page = await context.newPage();
  try {
    await page.goto('chrome://extensions/');
    const id = await page.evaluate(async () => {
      const extensions = await globalThis.chrome.developerPrivate.getExtensionsInfo();
      return extensions.find((extension) => extension.location === 'UNPACKED')?.id;
    });
    if (!id) {
      throw new Error(`${name}: unpacked extension not found`);
    }
    return id;
  } finally {
    await page.close();
  }
}

// Copies the extension so the source tree stays untouched. grantHosts become
// required host permissions, so chrome.permissions.request resolves without a prompt.
async function stageExtension(sourceDir, targetDir, grantHosts) {
  await fs.cp(sourceDir, targetDir, {
    recursive: true,
    filter: (src) => !/[\\/](node_modules|\.git)$/.test(src),
  });
  const manifestPath = path.join(targetDir, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  if (grantHosts.length > 0) {
    manifest.host_permissions = [...new Set([...(manifest.host_permissions ?? []), ...grantHosts])];
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  }
  return manifest;
}

// A fixture is a file path, or { body | path, contentType?, status? }.
function fixtureResponse(fixture) {
  return typeof fixture === 'string'
    ? { path: path.resolve(fixture) }
    : { status: 200, ...fixture };
}

async function instrumentWorker(worker) {
  await worker
    .evaluate(() => {
      if (globalThis.__extHarness) {
        return;
      }
      globalThis.__extHarness = true;
      const report = (kind, reason) =>
        console.error(`[${kind}] ${reason?.stack || reason?.message || String(reason)}`);
      globalThis.addEventListener('error', (event) =>
        report('uncaught', event.error ?? event.message)
      );
      globalThis.addEventListener('unhandledrejection', (event) =>
        report('unhandledrejection', event.reason)
      );
    })
    .catch(() => undefined); // A worker that stops before instrumentation has nothing to report.
}

/**
 * @param {string} name Directory name under extensions/.
 * @param {object} [options]
 * @param {Record<string, string|object>} [options.fixtures] URL glob -> fixture. Everything else is blocked.
 * @param {string[]} [options.grantHosts] Origins to pre-grant as host permissions.
 * @param {boolean} [options.headed] Show the browser window.
 * @param {string} [options.downloadsDir] Where downloads land (default: a temp dir).
 * @param {boolean} [options.clipboard] Grant clipboard read and write.
 * @param {string[]} [options.args] Extra Chromium CLI arguments.
 */
export async function launchExtension(name, options = {}) {
  const { fixtures = {}, grantHosts = [], headed = false, clipboard = false, args = [] } = options;
  const sourceDir = path.join(EXTENSIONS_DIR, name);
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), `ext-${name}-`));
  const extDir = path.join(tempRoot, 'extension');
  const downloadsDir = options.downloadsDir ?? path.join(tempRoot, 'downloads');
  const manifest = await stageExtension(sourceDir, extDir, grantHosts);
  const logs = [];
  const errors = [];
  const blocked = [];
  const downloads = [];
  // Files already in downloadsDir at launch are not new downloads.
  const claimedFiles = new Set(await fs.readdir(downloadsDir).catch(() => []));

  const context = await chromium.launchPersistentContext(path.join(tempRoot, 'profile'), {
    channel: 'chromium',
    headless: !headed,
    acceptDownloads: true,
    downloadsPath: downloadsDir,
    permissions: clipboard ? ['clipboard-read', 'clipboard-write'] : [],
    args: [
      `--disable-extensions-except=${extDir}`,
      `--load-extension=${extDir}`,
      OFFLINE_DNS,
      // Playwright does not attach to action popups; a second CDP client can (see openPopup).
      '--remote-debugging-port=0',
      ...args,
    ],
  });
  let popupBrowser = null;
  const close = async () => {
    await popupBrowser?.close().catch(() => undefined);
    await context.close().catch(() => undefined);
    await fs.rm(tempRoot, { recursive: true, force: true });
  };

  try {
    const record = (source, type, text) => {
      logs.push({ source, type, text });
      if (type === 'error') {
        errors.push(`${source}: ${text}`);
      }
    };
    const watchPage = (page) => {
      page.on('console', (msg) => record(`page ${page.url()}`, msg.type(), msg.text()));
      page.on('pageerror', (error) =>
        record(`page ${page.url()}`, 'error', error.stack || error.message)
      );
      page.on('download', (download) => downloads.push(download));
    };
    context.pages().forEach(watchPage);
    context.on('page', watchPage);

    // Most recent route wins: fixtures override the block-all route registered first.
    await context.route('**/*', (route) => {
      const url = route.request().url();
      if (LOCAL_SCHEMES.some((scheme) => url.startsWith(scheme))) {
        return route.continue();
      }
      blocked.push(url);
      return route.abort('blockedbyclient');
    });
    for (const [pattern, fixture] of Object.entries(fixtures)) {
      await context.route(pattern, (route) => route.fulfill(fixtureResponse(fixture)));
    }

    let sw = null;
    // Only the staged extension is enabled. On restart, keep tracking that same worker URL.
    const isOwnWorker = (worker) =>
      sw ? worker.url() === sw.url() : worker.url().startsWith('chrome-extension://');
    const adoptWorker = async (worker) => {
      sw = worker;
      worker.on('console', (msg) => record('service-worker', msg.type(), msg.text()));
      await instrumentWorker(worker);
    };
    if (manifest.background?.service_worker) {
      context.on('serviceworker', (worker) => isOwnWorker(worker) && adoptWorker(worker));
      const worker =
        context.serviceWorkers().find(isOwnWorker) ??
        (await context
          .waitForEvent('serviceworker', { predicate: isOwnWorker, timeout: SW_TIMEOUT_MS })
          .catch(() => null));
      if (!worker) {
        throw new Error(`${name}: no service worker registered within ${SW_TIMEOUT_MS} ms`);
      }
      if (sw !== worker) {
        await adoptWorker(worker);
      }
    }

    const id = sw ? new URL(sw.url()).hostname : await workerlessExtensionId(context, name);
    const url = (file = '') => `chrome-extension://${id}/${file.replace(/^\//, '')}`;
    return {
      context,
      get sw() {
        return sw;
      },
      id,
      manifest,
      url,
      logs,
      errors,
      blocked,
      downloadsDir,
      // Opens the real action popup with chrome.action.openPopup(). A popup opened
      // as a tab differs: its messages carry sender.tab, and the active tab is itself.
      // The target page (default: the first tab) is the active tab under the popup.
      // Bringing another page to the front closes the popup, as a click outside would.
      async openPopup(target) {
        const popupFile = manifest.action?.default_popup;
        if (!popupFile || !sw) {
          throw new Error(`${name}: openPopup needs action.default_popup and a service worker`);
        }
        // openPopup() needs an active window, which an open popup takes away.
        await popupBrowser?.close();
        await (target ?? context.pages()[0] ?? (await context.newPage())).bringToFront();
        await sw.evaluate(() => globalThis.chrome.action.openPopup());
        // The CDP client sees only popups that exist when it connects, so connect afterwards.
        const portFile = path.join(tempRoot, 'profile', 'DevToolsActivePort');
        const [port] = (await fs.readFile(portFile, 'utf8')).split('\n');
        popupBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
        // Connecting moves browser-wide downloads into the new client's temp dir; move them back.
        const browserSession = await popupBrowser.newBrowserCDPSession();
        await browserSession.send('Browser.setDownloadBehavior', {
          behavior: 'allowAndName',
          downloadPath: downloadsDir,
          eventsEnabled: true,
        });
        const popup = popupBrowser
          .contexts()
          .flatMap((c) => c.pages())
          .find((p) => p.url() === url(popupFile));
        if (!popup) {
          throw new Error(`${name}: action popup did not open`);
        }
        watchPage(popup);
        await popup.waitForLoadState();
        return popup;
      },
      // Returns { filename, path, content } for the next unclaimed finished download.
      // Page downloads arrive as Playwright download events. Extension downloads
      // (chrome.downloads) arrive only as GUID-named files in downloadsDir, so their
      // filename is null.
      async waitForDownload({ timeout = 15_000 } = {}) {
        const sizes = new Map();
        for (const deadline = Date.now() + timeout; Date.now() < deadline; await sleep(100)) {
          const download = downloads.shift();
          if (download) {
            const file = await download.path();
            claimedFiles.add(path.basename(file));
            return {
              filename: download.suggestedFilename(),
              path: file,
              content: await fs.readFile(file, 'utf8'),
            };
          }
          for (const entry of await fs.readdir(downloadsDir).catch(() => [])) {
            if (claimedFiles.has(entry) || entry.endsWith('.crdownload')) {
              continue;
            }
            const file = path.join(downloadsDir, entry);
            const { size } = await fs.stat(file);
            if (sizes.get(entry) === size) {
              claimedFiles.add(entry);
              return { filename: null, path: file, content: await fs.readFile(file, 'utf8') };
            }
            sizes.set(entry, size); // Return it once its size holds steady for one poll.
          }
        }
        throw new Error(`${name}: no download finished within ${timeout} ms`);
      },
      assertClean({ allowBlocked = [] } = {}) {
        const unexpected = blocked.filter(
          (u) => !allowBlocked.some((allowed) => u.startsWith(allowed))
        );
        const problems = [
          ...errors.map((e) => `error: ${e}`),
          ...unexpected.map((u) => `blocked request: ${u}`),
        ];
        if (problems.length > 0) {
          throw new Error(`${name} is not clean:\n${problems.join('\n')}`);
        }
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

const USAGE = `Usage: node tools/ext-harness.mjs <name> [--open <url>] [--fixture <glob>=<file>]...
  [--grant-host <origin>]... [--popup] [--click <selector>]... [--sw-eval <js>]
  [--shot <path>] [--headed]
Prints JSON { id, console, errors, blocked, screenshots[, swEval] }. Exits 1 on errors.`;

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      open: { type: 'string' },
      fixture: { type: 'string', multiple: true, default: [] },
      'grant-host': { type: 'string', multiple: true, default: [] },
      popup: { type: 'boolean', default: false },
      click: { type: 'string', multiple: true, default: [] },
      'sw-eval': { type: 'string' },
      shot: { type: 'string' },
      headed: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help || positionals.length !== 1) {
    console.log(USAGE);
    return values.help ? 0 : 2;
  }
  const fixtures = Object.fromEntries(
    values.fixture.map((entry) => {
      const split = entry.lastIndexOf('=');
      return [entry.slice(0, split), entry.slice(split + 1)];
    })
  );
  const ext = await launchExtension(positionals[0], {
    fixtures,
    grantHosts: values['grant-host'],
    headed: values.headed,
  });
  const report = {
    id: ext.id,
    console: ext.logs,
    errors: ext.errors,
    blocked: ext.blocked,
    screenshots: [],
  };
  try {
    let page = values.open ? (ext.context.pages()[0] ?? (await ext.context.newPage())) : null;
    if (page) {
      await page.goto(values.open);
    }
    if (values.popup) {
      page = await ext.openPopup(page);
    }
    if (values.click.length > 0 && !page) {
      throw new Error('--click needs --open or --popup');
    }
    for (const selector of values.click) {
      await page.click(selector);
    }
    if (values['sw-eval']) {
      report.swEval = await ext.sw.evaluate(values['sw-eval']);
    }
    await sleep(500); // Let late console output arrive.
    if (values.shot && page) {
      await page.screenshot({ path: values.shot });
      report.screenshots.push(path.resolve(values.shot));
    }
  } catch (error) {
    ext.errors.push(`harness: ${error.message}`);
  } finally {
    await ext.close();
  }
  console.log(JSON.stringify(report, null, 2));
  return report.errors.length > 0 ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.log(JSON.stringify({ errors: [`harness: ${error.message}`] }, null, 2));
      process.exit(1);
    }
  );
}
