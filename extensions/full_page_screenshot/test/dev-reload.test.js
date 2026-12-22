import assert from 'node:assert/strict';
import test from 'node:test';

import { installDevReload } from '../lib/dev-reload.js';

function createFakeCaches() {
  const store = new Map();
  return {
    async open() {
      return {
        async match(key) {
          const value = store.get(key);
          return value === undefined ? undefined : new Response(value);
        },
        async put(key, response) {
          store.set(key, await response.text());
        },
      };
    },
  };
}

function createFakeChrome({ updateUrl } = {}) {
  let reloads = 0;
  const alarmsCreated = [];
  return {
    get reloads() {
      return reloads;
    },
    alarmsCreated,
    chromeApi: {
      runtime: {
        getManifest: () => (updateUrl ? { update_url: updateUrl } : {}),
        getURL: (file) => `chrome-extension://test-id/${file}`,
        reload: () => {
          reloads += 1;
        },
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
      },
      alarms: {
        create: (name, info) => alarmsCreated.push({ name, info }),
        onAlarm: { addListener: () => {} },
      },
    },
  };
}

test('dev-reload is inactive for store-installed extensions with update_url', () => {
  const fake = createFakeChrome({ updateUrl: 'https://clients2.google.com/service/update2/crx' });
  const handle = installDevReload({ chromeApi: fake.chromeApi, cachesImpl: createFakeCaches() });
  assert.equal(handle, null);
  assert.equal(fake.alarmsCreated.length, 0);
});

test('dev-reload records baseline, reloads once on token change, and skips while busy', async () => {
  let tokenOnDisk = 'rev-1';
  let busy = false;
  const fake = createFakeChrome();
  const cachesImpl = createFakeCaches();
  const fetchImpl = async () => new Response(tokenOnDisk, { status: 200 });

  const handle = installDevReload({
    chromeApi: fake.chromeApi,
    fetchImpl,
    cachesImpl,
    isBusy: () => busy,
  });
  assert.ok(handle);

  // First check establishes baseline without reloading.
  assert.equal(await handle.checkForUpdate(), false);
  assert.equal(fake.reloads, 0);

  // Token changes while busy -> defers reload.
  tokenOnDisk = 'rev-2';
  busy = true;
  assert.equal(await handle.checkForUpdate(), false);
  assert.equal(fake.reloads, 0);

  // Idle -> persists new token and reloads once.
  busy = false;
  assert.equal(await handle.checkForUpdate(), true);
  assert.equal(fake.reloads, 1);

  // Subsequent check with same token does not loop.
  assert.equal(await handle.checkForUpdate(), false);
  assert.equal(fake.reloads, 1);
});

test('dev-reload ignores missing or oversized tokens', async () => {
  const fake = createFakeChrome();
  const cachesImpl = createFakeCaches();
  let response = new Response('', { status: 404 });
  const handle = installDevReload({
    chromeApi: fake.chromeApi,
    fetchImpl: async () => response,
    cachesImpl,
  });
  assert.equal(await handle.checkForUpdate(), false);

  response = new Response('x'.repeat(200), { status: 200 });
  assert.equal(await handle.checkForUpdate(), false);
  assert.equal(fake.reloads, 0);
});
