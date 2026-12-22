const ALARM_NAME = 'dev-reload-check';
const CACHE_NAME = 'ext-dev-reload-v1';
const CACHE_KEY_PATH = '__dev_reload_token__';
const TOKEN_FILE = '.reload-token';
const MAX_TOKEN_LENGTH = 128;
const CHECK_PERIOD_MINUTES = 2;

async function readDiskToken(runtime, fetchImpl) {
  try {
    const url = runtime.getURL(TOKEN_FILE);
    const response = await fetchImpl(url, { cache: 'no-store' });
    if (!response.ok) {
      return null;
    }
    const text = (await response.text()).trim();
    if (!text || text.length > MAX_TOKEN_LENGTH) {
      return null;
    }
    return text;
  } catch {
    return null;
  }
}

async function readCachedToken(runtime, cachesImpl) {
  try {
    const cache = await cachesImpl.open(CACHE_NAME);
    const match = await cache.match(runtime.getURL(CACHE_KEY_PATH));
    if (!match) {
      return null;
    }
    return (await match.text()).trim() || null;
  } catch {
    return null;
  }
}

async function writeCachedToken(runtime, cachesImpl, token) {
  try {
    const cache = await cachesImpl.open(CACHE_NAME);
    await cache.put(
      runtime.getURL(CACHE_KEY_PATH),
      new Response(token, { headers: { 'content-type': 'text/plain' } })
    );
  } catch {
    // Ignore cache storage errors.
  }
}

/**
 * Watches a local gitignored `.reload-token` file for unpacked extensions and
 * calls `chrome.runtime.reload()` when it changes and the extension is idle.
 * Completely inactive for store-installed extensions (`manifest.update_url`).
 */
export function installDevReload({
  chromeApi = globalThis.chrome,
  fetchImpl = globalThis.fetch,
  cachesImpl = globalThis.caches,
  isBusy = () => false,
} = {}) {
  const runtime = chromeApi?.runtime;
  const alarms = chromeApi?.alarms;
  if (!runtime?.getManifest || !runtime?.getURL || !runtime?.reload || !alarms?.create) {
    return null;
  }
  if (runtime.getManifest()?.update_url) {
    return null;
  }

  const ensureAlarm = () => {
    try {
      alarms.create(ALARM_NAME, { periodInMinutes: CHECK_PERIOD_MINUTES });
    } catch {
      // Ignore alarm registration errors.
    }
  };

  const recordBaseline = async () => {
    ensureAlarm();
    if (!cachesImpl || !fetchImpl) {
      return;
    }
    const token = await readDiskToken(runtime, fetchImpl);
    if (token) {
      await writeCachedToken(runtime, cachesImpl, token);
    }
  };

  const checkForUpdate = async () => {
    if (!cachesImpl || !fetchImpl || isBusy()) {
      return false;
    }
    const diskToken = await readDiskToken(runtime, fetchImpl);
    if (!diskToken) {
      return false;
    }
    const loadedToken = await readCachedToken(runtime, cachesImpl);
    if (!loadedToken) {
      await writeCachedToken(runtime, cachesImpl, diskToken);
      return false;
    }
    if (diskToken === loadedToken) {
      return false;
    }
    await writeCachedToken(runtime, cachesImpl, diskToken);
    runtime.reload();
    return true;
  };

  runtime.onInstalled?.addListener(() => {
    void recordBaseline();
  });
  runtime.onStartup?.addListener(() => {
    void recordBaseline();
  });
  alarms.onAlarm?.addListener((alarm) => {
    if (alarm?.name === ALARM_NAME) {
      void checkForUpdate();
    }
  });
  ensureAlarm();

  return { recordBaseline, checkForUpdate };
}
