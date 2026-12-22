const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const backgroundScript = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
let runtimeMessageListener;
let runtimeConnectListener;
let runtimeInstalledListener;
let runtimeStartupListener;
let contextMenuClickListener;
let commandListener;
function tabEvent() {
  const listeners = new Set();
  return {
    listeners,
    addListener: listener => listeners.add(listener),
    removeListener: listener => listeners.delete(listener),
    dispatch: (...args) => { for (const listener of listeners) listener(...args); }
  };
}

function tabsRemovedListener(id) {
  context.chrome.tabs.onRemoved.dispatch(id);
}

let nextDownloadId = 0;
function defaultDownload() {
  return Promise.resolve(++nextDownloadId);
}
function defaultDownloadSearch({ id }) {
  return Promise.resolve([{ id, state: 'complete' }]);
}
function sampleMarkdownData(overrides = {}) {
  return {
    mode: 'markdown',
    videoId: 'kxpbdFMgPJ4',
    filename: 'YouTube-Sample-2026-01-01-00-00-00.md',
    markdown: 'Sample Title\nhttps://www.youtube.com/watch?v=kxpbdFMgPJ4\n\nTranscript line',
    ...overrides
  };
}

const context = {
  btoa,
  chrome: {
    action: {
      onClicked: { addListener() {} },
      setBadgeBackgroundColor() {},
      setBadgeText() {},
      setTitle() {}
    },
    commands: {
      onCommand: {
        addListener(listener) {
          commandListener = listener;
        }
      }
    },
    contextMenus: {
      create() {},
      onClicked: {
        addListener(listener) {
          contextMenuClickListener = listener;
        }
      },
      removeAll(callback) {
        callback();
      }
    },
    downloads: {
      download: defaultDownload,
      onChanged: tabEvent(),
      search: defaultDownloadSearch
    },
    runtime: {
      id: "test-extension",
      getManifest: () => ({ action: { default_title: "Export" } }),
      onConnect: { addListener(listener) { runtimeConnectListener = listener; } },
      onInstalled: { addListener(listener) { runtimeInstalledListener = listener; } },
      onStartup: { addListener(listener) { runtimeStartupListener = listener; } },
      onMessage: {
        addListener(listener) {
          runtimeMessageListener = listener;
        }
      }
    },
    scripting: { executeScript() {} },
    tabs: {
      onRemoved: tabEvent(),
      onUpdated: tabEvent(),
      query() {}
    }
  },
  clearTimeout,
  console: {
    debug() {},
    error() {},
    log() {},
    warn() {}
  },
  importScripts(...files) {
    for (const file of files) {
      vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
    }
  },
  setTimeout(callback, delay) {
    const timer = setTimeout(callback, delay);
    timer.unref();
    return timer;
  },
  TextEncoder,
  URL
};

vm.createContext(context);
vm.runInContext(backgroundScript, context);

test('recognises supported YouTube video URLs', () => {
  const supportedUrls = [
    'https://www.youtube.com/watch?v=kxpbdFMgPJ4',
    'https://youtube.com/watch?v=kxpbdFMgPJ4',
    'https://m.youtube.com/watch?v=kxpbdFMgPJ4',
    'https://www.youtube.com/shorts/kxpbdFMgPJ4',
    'https://youtube.com/embed/kxpbdFMgPJ4',
    'https://www.youtube.com/live/kxpbdFMgPJ4',
    'https://youtu.be/kxpbdFMgPJ4'
  ];

  for (const url of supportedUrls) {
    assert.equal(context.isSupportedYouTubeVideoUrl(url), true, url);
  }
});

test('rejects non-video and non-YouTube URLs', () => {
  const unsupportedUrls = [
    '',
    'not a url',
    'https://youtu.be/',
    'https://youtu.be/not-a-video-id',
    'https://www.youtube.com/',
    'https://www.youtube.com/watch?v=not-a-video-id',
    'https://www.youtube.com/results?search_query=test',
    'http://www.youtube.com/watch?v=kxpbdFMgPJ4',
    'https://www.youtube.com/watch?v=%20kxpbdFMgPJ4%20',
    'https://www.m.youtube.com/watch?v=kxpbdFMgPJ4',
    'https://music.youtube.com/watch?v=kxpbdFMgPJ4',
    'https://youtu.be/kxpbdFMgPJ4/extra',
    'https://www.youtube.com/shorts/kxpbdFMgPJ4/extra',
    'https://www.youtube.com/embed/kxpbdFMgPJ4/extra',
    'https://www.youtube.com/live/kxpbdFMgPJ4/extra',
    'https://notyoutube.com/watch?v=kxpbdFMgPJ4',
    'https://example.com/youtu.be/kxpbdFMgPJ4',
    'https://www.youtube.com:8443/watch?v=kxpbdFMgPJ4',
    ['https://', 'user:pass', '@', 'www.youtube.com/watch?v=kxpbdFMgPJ4'].join(''),
    ['https://', 'user', '@', 'youtu.be/kxpbdFMgPJ4'].join(''),
    ['https://', ':pass', '@', 'www.youtube.com/shorts/kxpbdFMgPJ4'].join(''),
    'https://www.youtube.com//shorts///kxpbdFMgPJ4/',
    'https://www.youtube.com/shorts//kxpbdFMgPJ4',
    'https://www.youtube.com/embed/kxpbdFMgPJ4//',
    'https://youtu.be//kxpbdFMgPJ4'
  ];

  for (const url of unsupportedUrls) {
    assert.equal(context.isSupportedYouTubeVideoUrl(url), false, url);
  }
});

test('settles pending extraction from current content-script messages', async () => {
  const success = context.waitForExtraction(101, 1000);
  let ack = null;
  runtimeMessageListener(
    { type: 'EXTRACTION_SUCCESS' },
    { id: 'test-extension', frameId: 0, tab: { id: 101, url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4' } },
    response => { ack = response; }
  );
  await success;
  assert.equal(ack?.ok, true);

  const failure = context.waitForExtraction(102, 1000);
  let errAck = null;
  runtimeMessageListener(
    {
      type: 'EXTRACTION_ERROR',
      error: { message: 'No transcript available', code: 'NO_TRANSCRIPT' }
    },
    { id: 'test-extension', frameId: 0, tab: { id: 102, url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4' } },
    response => { errAck = response; }
  );
  await assert.rejects(failure, err => /No transcript available/.test(err.message) && err.code === 'NO_TRANSCRIPT');
  assert.equal(errAck?.ok, true);
});

test('batch export cleans up send failures and restores active tabs', async () => {
  const targetTab = {
    id: 201,
    status: 'complete',
    url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4'
  };
  const originalTab = {
    id: 202,
    status: 'complete',
    url: 'https://example.com/'
  };
  const activatedTabIds = [];
  let sendCount = 0;

  context.chrome.tabs.query = async query => {
    if (query.active) {
      return [originalTab];
    }
    return [targetTab, originalTab];
  };
  context.chrome.tabs.get = async () => targetTab;
  context.chrome.tabs.update = async tabId => {
    activatedTabIds.push(tabId);
  };
  context.chrome.tabs.sendMessage = async () => {
    sendCount++;
    throw new Error('Message delivery failed');
  };
  context.chrome.scripting.executeScript = async () => {};

  await context.exportAllYouTubeTabs();
  await context.exportAllYouTubeTabs();

  assert.equal(sendCount, 4, 'a failed batch must not leave the next run blocked');
  assert.deepEqual(
    activatedTabIds,
    [targetTab.id, originalTab.id, targetTab.id, originalTab.id]
  );
});

test('ignores messages from other extensions, subframes, malformed payloads, and unsupported pages', async () => {
  const pending = context.waitForExtraction(103, 1000);
  const validSender = { id: 'test-extension', frameId: 0, tab: { id: 103, url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4' } };
  runtimeMessageListener(null, validSender);
  runtimeMessageListener('EXTRACTION_SUCCESS', validSender);
  for (const sender of [
    { id: 'other', frameId: 0, tab: { id: 103, url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4' } },
    { id: 'test-extension', frameId: 1, tab: { id: 103, url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4' } },
    { id: 'test-extension', tab: { id: 103, url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4' } },
    { id: 'test-extension', frameId: 0, tab: { id: '103', url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4' } },
    { id: 'test-extension', frameId: 0, tab: { id: 103, url: 'https://evil.example/watch?v=kxpbdFMgPJ4' } },
    { id: 'test-extension', frameId: 0, tab: { id: 103 } }
  ]) runtimeMessageListener({ type: 'EXTRACTION_SUCCESS' }, sender);
  assert.equal(vm.runInContext('pendingExtractions.has(103)', context), true);
  context.settlePendingExtraction(103);
  await pending;
});

test('passes a main-world player snapshot to extraction', async () => {
 const tab = { id: 301, url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4', status: 'complete' };
 const snapshot = { videoId: 'kxpbdFMgPJ4', title: 'Current video', captionTracks: [] };
 const injectedFiles = [];
 context.chrome.tabs.get = async () => tab;
 context.chrome.scripting.executeScript = async options => {
   if (options.files) injectedFiles.push(Array.from(options.files));
   return options.world === 'MAIN' ? [{result: snapshot}] : [];
 };
 context.chrome.tabs.sendMessage = async (tabId, message) => {
   assert.equal(message.snapshot, snapshot);
   assert.equal(typeof message.requestId, 'number');
   runtimeMessageListener({type: 'EXTRACTION_SUCCESS', requestId: message.requestId, data: sampleMarkdownData()}, {id: 'test-extension', frameId: 0, tab});
 };
 assert.equal(await context.executeTranscriptAction(tab), true);
 assert.deepEqual(injectedFiles, [['lib/youtube-url.js', 'lib/transcript-parser.js', 'content.js']]);
});

test('batch preserves focus for loaded tabs and activates discarded tabs', async () => {
 const original = {id: 402, url: 'https://example.com/', status: 'complete'};
 const tab = {id: 401, url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4', status: 'complete'};
 const activations = [];
 context.chrome.tabs.query = async query => query.active ? [original] : [tab, original];
 context.chrome.tabs.get = async () => tab;
 context.chrome.tabs.update = async id => activations.push(id);
 context.chrome.tabs.sendMessage = async (tabId, message) => runtimeMessageListener({type: 'EXTRACTION_SUCCESS', requestId: message.requestId, data: sampleMarkdownData()}, {id: 'test-extension', frameId: 0, tab});
 context.chrome.scripting.executeScript = async () => [];
 await context.exportAllYouTubeTabs();
 assert.deepEqual(activations, []);
 tab.discarded = true;
 await context.exportAllYouTubeTabs();
 assert.deepEqual(activations, [tab.id, original.id]);
});
test('batch retries a loaded tab once with activation', async () => {
 const tab = {id: 501, url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4', status: 'complete'};
 const original = {id: 502};
 const activations = [];
 let attempts = 0;
 context.chrome.tabs.query = async query => query.active ? [original] : [tab];
 context.chrome.tabs.get = async () => tab;
 context.chrome.tabs.update = async id => activations.push(id);
 context.chrome.tabs.sendMessage = async (tabId, message) => {
  if (++attempts === 1) throw new Error('Background tab unavailable');
  runtimeMessageListener({type: 'EXTRACTION_SUCCESS', requestId: message.requestId, data: sampleMarkdownData()}, {id: 'test-extension', frameId: 0, tab});
 };
 await context.exportAllYouTubeTabs();
 assert.equal(attempts, 2);
 assert.deepEqual(activations, [tab.id, original.id]);
});

test('explains a batch with no open YouTube videos', async () => {
  const current = { id: 701, url: 'https://example.com/', status: 'complete' };
  const titles = [];
  context.chrome.tabs.query = async query => query.active ? [current] : [current];
  context.chrome.action.setTitle = details => { titles.push(details.title); };
  context.chrome.action.setBadgeText = () => {};
  context.chrome.action.setBadgeBackgroundColor = () => {};
  await context.exportAllYouTubeTabs();
  assert.ok(titles.includes('No open YouTube videos to export'));
});

test('a previous port disconnect cannot cancel a later extraction', async () => {
 const first = context.waitForExtraction(601, 1000);
 let disconnect;
 runtimeConnectListener({ name: 'yt-transcript', sender: {id: 'test-extension', frameId: 0, tab: {id: 601, url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4'}}, onMessage: {addListener() {}}, onDisconnect: {addListener(listener) {disconnect = listener;}}, disconnect() {} });
 context.settlePendingExtraction(601);
 await first;
 const second = context.waitForExtraction(601, 1000);
 disconnect();
 assert.equal(vm.runInContext('pendingExtractions.has(601)', context), true);
 context.settlePendingExtraction(601);
 await second;
});

test('playerSnapshot skips stale window.ytInitialData and handles cyclic/large trees', () => {
  const runSnapshot = (playerResponse, initialData) => {
    const pageContext = {
      document: {
        querySelector: selector => selector === '#movie_player'
          ? { getPlayerResponse: () => playerResponse }
          : null
      },
      window: {
        ytInitialData: initialData
      }
    };
    return vm.runInNewContext(`(${context.playerSnapshot.toString()})()`, pageContext);
  };

  const response = {
    videoDetails: { videoId: 'kxpbdFMgPJ4', title: 'Current Video' },
    engagementPanels: [{ getTranscriptEndpoint: { params: 'response-params' } }]
  };
  const staleInitialData = {
    currentVideoEndpoint: { watchEndpoint: { videoId: 'dQw4w9WgXcQ' } },
    engagementPanels: [{ getTranscriptEndpoint: { params: 'stale-params' } }]
  };
  const snapFromFallback = runSnapshot(response, staleInitialData);
  assert.equal(snapFromFallback.videoId, 'kxpbdFMgPJ4');
  assert.equal(snapFromFallback.transcriptParams, 'response-params');

  const matchingInitialData = {
    currentVideoEndpoint: { watchEndpoint: { videoId: 'kxpbdFMgPJ4' } },
    empty: { getTranscriptEndpoint: { params: '' } },
    items: Array.from({ length: 10000 }, (_, i) => ({ index: i }))
  };
  matchingInitialData.self = matchingInitialData;
  matchingInitialData.items.push({ getTranscriptEndpoint: { params: 'fresh-initial-params' } });
  const snapFromInitial = runSnapshot(response, matchingInitialData);
  assert.equal(snapFromInitial.transcriptParams, 'fresh-initial-params');
});

test('planBatchTabs filters supported videos and picks the best tab per video ID', () => {
  const youtubeUrl = require('../lib/youtube-url.js');
  const tabs = [
    { id: 1, url: 'https://example.com/', active: true, status: 'complete' },
    { id: 2, url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4', discarded: true, status: 'complete' },
    { id: 3, url: 'https://youtu.be/kxpbdFMgPJ4', discarded: false, status: 'complete' },
    { id: 4, url: 'https://m.youtube.com/watch?v=kxpbdFMgPJ4', active: true, discarded: false, status: 'complete' },
    { id: 5, url: 'https://www.youtube.com/shorts/hzA0sE7GVcU', discarded: false, status: 'loading' },
    { id: 6, url: 'https://www.youtube.com/watch?v=hzA0sE7GVcU', discarded: false, status: 'complete' },
    { id: 7, url: 'https://www.youtube.com/watch?v=E6QjMPa3KcM', discarded: true, status: 'unloaded' },
    { id: 8, url: 'https://www.youtube.com/live/E6QjMPa3KcM', discarded: true, status: 'unloaded' }
  ];

  const plan = youtubeUrl.planBatchTabs(tabs);
  assert.deepEqual(plan.targets.map(t => t.id), [4, 6, 7]);
  assert.equal(plan.duplicateCount, 4);
  assert.deepEqual(youtubeUrl.planBatchTabs(null), { targets: [], duplicateCount: 0 });
});

test('runTranscriptAction re-fetches live tab URL to prevent TOCTOU injection and clears missing-URL badge', async () => {
  const staleTab = { id: 801, url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4', status: 'complete' };
  const scriptCalls = [];
  const badges = [];
  const titles = [];

  context.chrome.action.setBadgeText = details => badges.push(details);
  context.chrome.action.setBadgeBackgroundColor = () => {};
  context.chrome.action.setTitle = details => titles.push(details);
  context.chrome.scripting.executeScript = async opts => {
    scriptCalls.push(opts);
    return [];
  };

  // Case 1: tab navigated off YouTube before injection.
  context.chrome.tabs.get = async () => ({ id: 801, url: 'https://example.com/' });
  const offYouTube = await context.runTranscriptAction(staleTab);
  assert.equal(offYouTube.ok, false);
  assert.equal(offYouTube.code, 'NO_VIDEO');
  assert.equal(scriptCalls.length, 0, 'must not inject content.js or MAIN world script onto non-YouTube URL');

  // Case 2: live tab has no URL -> non-sticky 3000ms badge with explanatory title.
  context.chrome.tabs.get = async () => ({ id: 801 });
  const missingUrl = await context.runTranscriptAction(staleTab);
  assert.equal(missingUrl.ok, false);
  assert.equal(missingUrl.code, 'NO_VIDEO');
  assert.equal(scriptCalls.length, 0);
  assert.equal(vm.runInContext('badgeTimers.has(801)', context), true, 'missing-URL badge must schedule auto-clear timer');
  assert.match(titles.at(-1).title, /unavailable/i);

  // A different supported video is still the wrong target.
  context.chrome.tabs.get = async () => ({ ...staleTab, url: 'https://youtu.be/dQw4w9WgXcQ' });
  const changed = await context.runTranscriptAction(staleTab);
  assert.equal(changed.code, 'VIDEO_CHANGED');
  assert.equal(scriptCalls.length, 0);
});

test('readPlayerSnapshot handles executeScript rejection/timeout non-fatally and propagates closed-tab error', async () => {
  const videoTab = { id: 811, url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4', status: 'complete' };

  // 1. MAIN-world executeScript rejects -> returns null, extraction continues with snapshot: null.
  context.chrome.tabs.get = async () => videoTab;
  context.chrome.scripting.executeScript = async opts => {
    if (opts.world === 'MAIN') throw new Error('Main world blocked');
    return [];
  };
  let receivedSnapshot = 'unset';
  context.chrome.tabs.sendMessage = async (tabId, message) => {
    receivedSnapshot = message.snapshot;
    runtimeMessageListener(
      { type: 'EXTRACTION_SUCCESS', requestId: message.requestId, data: sampleMarkdownData({ filename: 'test.md' }) },
      { id: 'test-extension', frameId: 0, tab: videoTab }
    );
  };
  const result = await context.runTranscriptAction(videoTab);
  assert.equal(result.ok, true);
  assert.equal(result.filename, 'test.md');
  assert.equal(receivedSnapshot, null);

  // 2. Hung executeScript times out cleanly within bound and returns null.
  const savedSetTimeout = context.setTimeout;
  context.setTimeout = (cb, delay) => setTimeout(cb, delay);
  try {
    context.chrome.scripting.executeScript = () => new Promise(() => {});
    const started = Date.now();
    const timedOutSnap = await context.readPlayerSnapshot(videoTab, 30);
    assert.equal(timedOutSnap, null);
    assert.ok(Date.now() - started < 500, 'bounded snapshot timeout must resolve promptly');

    // 3. Hung executeScript during exportAllYouTubeTabs never stalls batch or leaves batchExportInProgress stuck.
    context.setTimeout = (cb, delay) => {
      const capped = delay >= 1000 ? 15 : delay;
      return setTimeout(cb, capped);
    };
    context.chrome.tabs.query = async query => query.active ? [videoTab] : [videoTab];
    context.chrome.tabs.get = async () => videoTab;
    context.chrome.scripting.executeScript = opts => opts.world === 'MAIN' ? new Promise(() => {}) : Promise.resolve([]);
    context.chrome.tabs.sendMessage = async (tabId, message) => {
      assert.equal(message.snapshot, null);
      runtimeMessageListener(
        { type: 'EXTRACTION_SUCCESS', requestId: message.requestId, data: sampleMarkdownData() },
        { id: 'test-extension', frameId: 0, tab: videoTab }
      );
    };
    await context.exportAllYouTubeTabs();
    assert.equal(vm.runInContext('batchExportInProgress', context), false);
  } finally {
    context.setTimeout = savedSetTimeout;
  }

  // 4. chrome.tabs.get failure (closed tab) still throws.
  context.chrome.tabs.get = async () => { throw new Error('No tab with id: 811'); };
  assert.equal((await context.runTranscriptAction(videoTab)).code, 'TAB_CLOSED');
});

test('requestId correlation ignores stale messages, acks completion, and prevents post-export navigation double download', async () => {
  const tab = { id: 821, url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4', status: 'complete' };
  const original = { id: 822, url: 'https://example.com/', status: 'complete' };
  const seenRequestIds = [];
  let sendAttempts = 0;

  context.chrome.tabs.query = async query => query.active ? [original] : [tab, original];
  context.chrome.tabs.get = async () => tab;
  context.chrome.tabs.update = async () => { throw new Error('must not activate/retry after post-export navigation'); };
  context.chrome.scripting.executeScript = async () => [];
  context.chrome.tabs.sendMessage = async (tabId, message) => {
    sendAttempts++;
    seenRequestIds.push(message.requestId);

    // Connect keepalive port while still on YouTube.
    let disconnectPort;
    runtimeConnectListener({
      name: 'yt-transcript',
      sender: { id: 'test-extension', frameId: 0, tab },
      onMessage: { addListener() {} },
      onDisconnect: { addListener(fn) { disconnectPort = fn; } },
      disconnect() {}
    });

    // A missing ID cannot complete a numbered request, even from the correct tab.
    for (const type of ['EXTRACTION_ERROR', 'EXTRACTION_SUCCESS']) {
      runtimeMessageListener({ type }, { id: 'test-extension', frameId: 0, tab }, () => assert.fail('missing ID'));
      assert.equal(vm.runInContext('pendingExtractions.has(821)', context), true);
    }
    // Stale requestId must be ignored.
    let staleAck = null;
    runtimeMessageListener(
      { type: 'EXTRACTION_ERROR', requestId: message.requestId - 1, error: { message: 'Stale failure' } },
      { id: 'test-extension', frameId: 0, tab },
      res => { staleAck = res; }
    );
    assert.equal(staleAck, null);

    // Simulate tab navigating off YouTube right after writing the file, then sending EXTRACTION_SUCCESS with matching requestId.
    const navigatedTab = { id: 821, url: 'https://example.com/after-download' };
    let ack = null;
    runtimeMessageListener(
      { type: 'EXTRACTION_SUCCESS', requestId: message.requestId, data: sampleMarkdownData({ filename: 'done.md' }) },
      { id: 'test-extension', frameId: 0, tab: navigatedTab },
      res => { ack = res; }
    );
    assert.equal(ack?.ok, true);

    // Port disconnects after ack; must not settle as interrupted or trigger retry.
    disconnectPort();
  };

  await context.exportAllYouTubeTabs();
  assert.equal(sendAttempts, 1, 'must not retry and double-download after acked post-navigation success');

  // Second run must receive a strictly greater requestId.
  await context.exportAllYouTubeTabs();
  assert.equal(seenRequestIds.length, 2);
  assert.ok(seenRequestIds[1] > seenRequestIds[0], 'requestId must be monotonic');
});

test('onConnect disconnects unauthorized, subframe, and unknown ports before inspecting port name', () => {
  const cases = [
    { name: 'yt-transcript', sender: { id: 'other', frameId: 0, tab: { id: 831, url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4' } } },
    { name: 'yt-transcript', sender: { id: 'test-extension', frameId: 2, tab: { id: 831, url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4' } } },
    { name: 'yt-transcript', sender: { id: 'test-extension', tab: { id: 831, url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4' } } },
    { name: 'yt-transcript', sender: { id: 'test-extension', frameId: 0, tab: { id: 831, url: 'https://evil.example/watch?v=kxpbdFMgPJ4' } } },
    { name: 'unknown-port', sender: { id: 'test-extension', frameId: 0, tab: { id: 831, url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4' } } }
  ];

  for (const spec of cases) {
    let disconnected = false;
    let listened = false;
    runtimeConnectListener({
      ...spec,
      disconnect() { disconnected = true; },
      onMessage: { addListener() { listened = true; } },
      onDisconnect: { addListener() { listened = true; } }
    });
    assert.equal(disconnected, true, `expected disconnect for ${JSON.stringify(spec)}`);
    assert.equal(listened, false, `must not attach listeners for ${JSON.stringify(spec)}`);
  }
});

test('EXTRACTION_ERROR shows badge only once and tabs.onRemoved clears badge timer without calling chrome.action', async () => {
  const tab = { id: 841, url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4', status: 'complete' };
  const badgeEvents = [];
  const actionCallsAfterRemove = [];
  let recordAction = false;

  context.chrome.action.setBadgeText = details => {
    badgeEvents.push(details);
    if (recordAction) actionCallsAfterRemove.push('setBadgeText');
  };
  context.chrome.action.setBadgeBackgroundColor = () => {
    if (recordAction) actionCallsAfterRemove.push('setBadgeBackgroundColor');
  };
  context.chrome.action.setTitle = () => {
    if (recordAction) actionCallsAfterRemove.push('setTitle');
  };
  context.chrome.tabs.get = async () => tab;
  context.chrome.scripting.executeScript = async () => [];
  context.chrome.tabs.sendMessage = async (tabId, message) => {
    runtimeMessageListener(
      { type: 'EXTRACTION_ERROR', requestId: message.requestId, error: { code: 'NO_TRANSCRIPT', message: 'No transcript' } },
      { id: 'test-extension', frameId: 0, tab }
    );
  };

  const res = await context.runTranscriptAction(tab);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'NO_TRANSCRIPT');
  const errorBadges = badgeEvents.filter(b => b.tabId === 841 && b.text === '!');
  assert.equal(errorBadges.length, 1, 'EXTRACTION_ERROR must not call showBadge twice');
  assert.equal(vm.runInContext('badgeTimers.has(841)', context), true);

  recordAction = true;
  tabsRemovedListener(841);
  assert.equal(vm.runInContext('badgeTimers.has(841)', context), false);
  assert.deepEqual(actionCallsAfterRemove, [], 'tabs.onRemoved must not call chrome.action on closed tab');
});

test('batch export displays busy badge on concurrent trigger, live progress, skips redundant activation, and formats summary colors/tooltips', async () => {
  // 1. Concurrent click while batchExportInProgress === true shows busy badge.
  const activeTab = { id: 900, url: 'https://example.com/', active: true, status: 'complete' };
  const busyBadges = [];
  const busyTitles = [];
  context.chrome.tabs.query = async () => [activeTab];
  context.chrome.action.setBadgeText = d => busyBadges.push(d);
  context.chrome.action.setBadgeBackgroundColor = () => {};
  context.chrome.action.setTitle = d => busyTitles.push(d);

  vm.runInContext('batchExportInProgress = true', context);
  try {
    await context.exportAllYouTubeTabs();
  } finally {
    vm.runInContext('batchExportInProgress = false', context);
  }
  assert.equal(busyBadges.at(-1).text, '⏳');
  assert.equal(busyTitles.at(-1).title, 'Batch export already in progress');

  // 2. Skip redundant activation retry when tab.active === true, or result.code === ALREADY_RUNNING / NO_VIDEO;
  //    verify live progress badge + #FF0000 when 0 succeed + tooltip with skipped duplicates and up to 3 failures (+N more).
  const tabActive = { id: 901, active: true, status: 'complete', title: '(9+) Active Vid - YouTube', url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4' };
  const tabDup = { id: 902, active: false, status: 'complete', title: '(9+) Active Vid - YouTube', url: 'https://youtu.be/kxpbdFMgPJ4' };
  const tabRunning = { id: 903, active: false, status: 'complete', title: 'Running Vid - YouTube', url: 'https://www.youtube.com/watch?v=hzA0sE7GVcU' };
  const tabNoVideo = { id: 904, active: false, status: 'complete', title: 'Navigated Vid - YouTube', url: 'https://www.youtube.com/watch?v=E6QjMPa3KcM' };
  const tabFail4 = { id: 905, active: false, status: 'complete', title: 'Fourth Fail - YouTube', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' };
  const allTabs = [tabActive, tabDup, tabRunning, tabNoVideo, tabFail4];

  const badgeLog = [];
  const colorLog = [];
  const titleLog = [];
  const activated = [];

  context.chrome.tabs.query = async query => query.active ? [tabActive] : allTabs;
  context.chrome.tabs.get = async id => {
    if (id === 904) return { ...tabNoVideo, url: 'https://example.com/' };
    return allTabs.find(t => t.id === id);
  };
  context.chrome.tabs.update = async id => { activated.push(id); };
  context.chrome.scripting.executeScript = async () => [];
  context.chrome.action.setBadgeText = d => badgeLog.push(d);
  context.chrome.action.setBadgeBackgroundColor = d => colorLog.push(d);
  context.chrome.action.setTitle = d => titleLog.push(d);
  context.chrome.tabs.sendMessage = async (tabId, message) => {
    const tab = allTabs.find(t => t.id === tabId);
    const code = tabId === 903 ? 'ALREADY_RUNNING' : 'NO_TRANSCRIPT';
    const msg = tabId === 903 ? 'Extraction already in progress' : 'No transcript';
    runtimeMessageListener(
      { type: 'EXTRACTION_ERROR', requestId: message.requestId, error: { code, message: msg } },
      { id: 'test-extension', frameId: 0, tab }
    );
  };

  await context.exportAllYouTubeTabs();

  // Only tabFail4 (not active, not ALREADY_RUNNING, not NO_VIDEO) should be activated for retry (+ restore tabActive).
  assert.deepEqual(activated, [905, 901]);

  // Live progress badges on currentTab (901) must not be clobbered by per-tab '...' or '!' badges.
  const currentTabBadges = badgeLog.filter(b => b.tabId === 901).map(b => b.text);
  assert.deepEqual(currentTabBadges, ['0/4', '1/4', '2/4', '3/4', '4/4', '!']);
  assert.equal(colorLog.filter(c => c.tabId === 901).at(-1).color, '#FF0000');

  const finalTooltip = titleLog.filter(t => t.tabId === 901).at(-1).title;
  assert.match(finalTooltip, /^0 of 4 transcripts exported\n/);
  assert.match(finalTooltip, /Skipped 1 duplicate video/);
  assert.match(finalTooltip, /- Active Vid: No transcript/);
  assert.match(finalTooltip, /- Running Vid: Extraction already in progress/);
  assert.match(finalTooltip, /- Navigated Vid: Export failed/);
  assert.match(finalTooltip, /\+1 more$/);

  // 3. Partial success (#FFA500) and all success (#4CAF50) plus >4-char progress format (10 tabs).
  const tenTabs = Array.from({ length: 10 }, (_, idx) => ({
    id: 950 + idx,
    active: idx === 0,
    status: 'complete',
    title: `Video ${idx + 1} - YouTube`,
    url: `https://www.youtube.com/watch?v=vid0000000${idx}`
  }));
  badgeLog.length = 0;
  colorLog.length = 0;
  titleLog.length = 0;

  context.chrome.tabs.query = async query => query.active ? [tenTabs[0]] : tenTabs;
  context.chrome.tabs.get = async id => tenTabs.find(t => t.id === id);
  context.chrome.tabs.update = async () => {};
  context.chrome.tabs.sendMessage = async (tabId, message) => {
    const tab = tenTabs.find(t => t.id === tabId);
    if (tabId === 959) {
      runtimeMessageListener(
        { type: 'EXTRACTION_ERROR', requestId: message.requestId, error: { code: 'NO_TRANSCRIPT', message: 'No captions' } },
        { id: 'test-extension', frameId: 0, tab }
      );
      return;
    }
    runtimeMessageListener(
      { type: 'EXTRACTION_SUCCESS', requestId: message.requestId, data: sampleMarkdownData() },
      { id: 'test-extension', frameId: 0, tab }
    );
  };

  await context.exportAllYouTubeTabs();
  const tenTabBadges = badgeLog.filter(b => b.tabId === 950).map(b => b.text);
  assert.ok(tenTabBadges.includes('9/10'), '4-char ratio is kept');
  assert.ok(tenTabBadges.includes('10'), '5-char ratio 10/10 collapses to done count');
  assert.equal(colorLog.filter(c => c.tabId === 950).at(-1).color, '#FFA500');
  assert.doesNotMatch(titleLog.filter(t => t.tabId === 950).at(-1).title, /Skipped/);

  // All ok -> #4CAF50
  colorLog.length = 0;
  context.chrome.tabs.sendMessage = async (tabId, message) => {
    const tab = tenTabs.find(t => t.id === tabId);
    runtimeMessageListener(
      { type: 'EXTRACTION_SUCCESS', requestId: message.requestId, data: sampleMarkdownData() },
      { id: 'test-extension', frameId: 0, tab }
    );
  };
  await context.exportAllYouTubeTabs();
  assert.equal(colorLog.filter(c => c.tabId === 950).at(-1).color, '#4CAF50');
});

test('registerContextMenus registers action and host-restricted YouTube page menus on install and startup', () => {
  const created = [];
  let removeAllCount = 0;
  const warnings = [];
  const savedCreate = context.chrome.contextMenus.create;
  const savedRemoveAll = context.chrome.contextMenus.removeAll;
  const savedWarn = context.console.warn;

  context.chrome.contextMenus.removeAll = cb => {
    removeAllCount++;
    cb();
  };
  context.chrome.contextMenus.create = (props, cb) => {
    created.push(props);
    if (props.id === 'yt-page-copy-current') {
      context.chrome.runtime.lastError = { message: 'duplicate id' };
    } else {
      delete context.chrome.runtime.lastError;
    }
    cb?.();
    delete context.chrome.runtime.lastError;
  };
  context.console.warn = (...args) => warnings.push(args.join(' '));

  try {
    runtimeInstalledListener();
    runtimeStartupListener();

    assert.equal(removeAllCount, 2);
    assert.equal(created.length, 10);
    const firstBatch = created.slice(0, 5);
    assert.deepEqual(
      firstBatch.map(item => ({ id: item.id, contexts: Array.from(item.contexts) })),
      [
        { id: 'yt-export-current', contexts: ['action'] },
        { id: 'yt-copy-current', contexts: ['action'] },
        { id: 'yt-export-all', contexts: ['action'] },
        { id: 'yt-page-export-current', contexts: ['page'] },
        { id: 'yt-page-copy-current', contexts: ['page'] }
      ]
    );

    const expectedHosts = [
      'https://youtube.com/*',
      'https://www.youtube.com/*',
      'https://m.youtube.com/*',
      'https://youtu.be/*'
    ];
    for (const pageItem of firstBatch.slice(3)) {
      assert.deepEqual(Array.from(pageItem.documentUrlPatterns), expectedHosts);
    }
    assert.equal(warnings.length, 2, 'must inspect chrome.runtime.lastError in create callback');
  } finally {
    context.chrome.contextMenus.create = savedCreate;
    context.chrome.contextMenus.removeAll = savedRemoveAll;
    context.console.warn = savedWarn;
    delete context.chrome.runtime.lastError;
  }
});

test('page context menu items and keyboard commands route to markdown, clipboard, and batch export', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.permissions.slice().sort(), ['alarms', 'clipboardWrite', 'contextMenus', 'downloads', 'scripting']);
  assert.deepEqual(Object.keys(manifest.commands).sort(), ['copy-current', 'export-all', 'export-current']);
  for (const cmd of Object.values(manifest.commands)) {
    assert.equal(Object.prototype.hasOwnProperty.call(cmd, 'suggested_key'), false, 'commands must not force suggested_key');
  }

  const videoTab = { id: 980, active: true, status: 'complete', url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4' };
  const secondTab = { id: 981, active: false, status: 'complete', url: 'https://www.youtube.com/watch?v=hzA0sE7GVcU' };
  const sentMessages = [];

  context.chrome.tabs.query = async query => query.active ? [videoTab] : [videoTab, secondTab];
  context.chrome.tabs.get = async id => (id === 981 ? secondTab : videoTab);
  context.chrome.tabs.update = async () => {};
  context.chrome.scripting.executeScript = async () => [];
  context.chrome.tabs.sendMessage = async (tabId, message) => {
    sentMessages.push({ tabId, mode: message.mode });
    const tab = tabId === 981 ? secondTab : videoTab;
    runtimeMessageListener(
      {
        type: 'EXTRACTION_SUCCESS',
        requestId: message.requestId,
        data: message.mode === 'clipboard' ? { mode: 'clipboard', videoId: 'kxpbdFMgPJ4' } : sampleMarkdownData()
      },
      { id: 'test-extension', frameId: 0, tab }
    );
  };

  // Page context menu clicks
  contextMenuClickListener({ menuItemId: 'yt-page-export-current' }, videoTab);
  await new Promise(resolve => setTimeout(resolve, 10));
  contextMenuClickListener({ menuItemId: 'yt-page-copy-current' }, videoTab);
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.deepEqual(sentMessages, [
    { tabId: 980, mode: 'markdown' },
    { tabId: 980, mode: 'clipboard' }
  ]);

  // Keyboard commands: export-current (with tab), copy-current (fallback to active tab query), export-all, and unknown.
  sentMessages.length = 0;
  commandListener('export-current', videoTab);
  await new Promise(resolve => setTimeout(resolve, 10));
  commandListener('copy-current');
  await new Promise(resolve => setTimeout(resolve, 10));
  commandListener('unknown-command', videoTab);
  await new Promise(resolve => setTimeout(resolve, 10));
  commandListener('export-all');
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.deepEqual(sentMessages, [
    { tabId: 980, mode: 'markdown' },
    { tabId: 980, mode: 'clipboard' },
    { tabId: 980, mode: 'markdown' },
    { tabId: 981, mode: 'markdown' }
  ]);
});

test('batch export preserves progress tooltip across all loop updates including active-operation skips', async () => {
  const tab1 = { id: 911, active: true, status: 'complete', title: 'First Video - YouTube', url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4' };
  const tab2 = { id: 912, active: false, status: 'complete', title: 'Busy Video - YouTube', url: 'https://www.youtube.com/watch?v=hzA0sE7GVcU' };
  const tab3 = { id: 913, active: false, status: 'complete', title: 'Third Video - YouTube', url: 'https://www.youtube.com/watch?v=E6QjMPa3KcM' };
  const allTabs = [tab1, tab2, tab3];
  const titlesForCurrent = [];

  context.chrome.tabs.query = async query => query.active ? [tab1] : allTabs;
  context.chrome.tabs.get = async id => allTabs.find(t => t.id === id);
  context.chrome.tabs.update = async () => {};
  context.chrome.scripting.executeScript = async () => [];
  context.chrome.action.setBadgeText = () => {};
  context.chrome.action.setBadgeBackgroundColor = () => {};
  context.chrome.action.setTitle = details => {
    if (details.tabId === tab1.id) {
      titlesForCurrent.push(details.title);
    }
  };
  context.chrome.tabs.sendMessage = async (tabId, message) => {
    const tab = allTabs.find(t => t.id === tabId);
    runtimeMessageListener(
      { type: 'EXTRACTION_SUCCESS', requestId: message.requestId, data: sampleMarkdownData() },
      { id: 'test-extension', frameId: 0, tab }
    );
  };

  vm.runInContext('activeOperations.set(912, "markdown")', context);
  try {
    await context.exportAllYouTubeTabs();
  } finally {
    vm.runInContext('activeOperations.delete(912)', context);
  }

  assert.deepEqual(titlesForCurrent.slice(0, 4), [
    'Exporting 0 of 3 transcripts...',
    'Exporting 1 of 3 transcripts...',
    'Exporting 2 of 3 transcripts...',
    'Exporting 3 of 3 transcripts...'
  ]);
  assert.match(titlesForCurrent[4], /^2 of 3 transcripts exported\n/);
  assert.equal(titlesForCurrent.includes('Export'), false, 'progress loop must not reset tooltip to default_title');
});

test('batch export skips activation retry when attempt 1 fails with TAB_CLOSED', async () => {
  const originalTab = { id: 921, active: true, status: 'complete', url: 'https://example.com/' };
  const closedMidRunTab = { id: 920, active: false, status: 'complete', title: 'Closing Video - YouTube', url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4' };
  const alreadyClosedTab = { id: 922, active: false, status: 'complete', title: 'Gone Video - YouTube', url: 'https://www.youtube.com/watch?v=hzA0sE7GVcU' };

  const activations = [];
  const sentTabIds = [];
  const summaryTitles = [];

  context.chrome.tabs.query = async query => query.active ? [originalTab] : [closedMidRunTab, alreadyClosedTab, originalTab];
  context.chrome.tabs.get = async id => {
    if (id === closedMidRunTab.id) return closedMidRunTab;
    throw new Error(`No tab with id: ${id}`);
  };
  context.chrome.tabs.update = async id => {
    activations.push(id);
  };
  context.chrome.scripting.executeScript = async () => [];
  context.chrome.action.setBadgeText = () => {};
  context.chrome.action.setBadgeBackgroundColor = () => {};
  context.chrome.action.setTitle = details => {
    if (details.tabId === originalTab.id) summaryTitles.push(details.title);
  };
  context.chrome.tabs.sendMessage = async tabId => {
    sentTabIds.push(tabId);
    tabsRemovedListener(tabId);
  };

  await context.exportAllYouTubeTabs();

  assert.deepEqual(activations, [], 'TAB_CLOSED must not trigger chrome.tabs.update activation retry');
  assert.deepEqual(sentTabIds, [920], 'mid-run closed tab must not be retried and pre-closed tab must not be messaged');
  const finalTitle = summaryTitles.at(-1);
  assert.match(finalTitle, /^0 of 2 transcripts exported\n/);
  assert.match(finalTitle, /- Closing Video: Tab closed/);
  assert.match(finalTitle, /- Gone Video: No tab with id: 922/);
});

test('batch runs three loaded tabs at once before sequential activation and restoration', async () => {
  const tabs = Array.from({ length: 6 }, (_, id) => ({
    id, url: 'https://youtu.be/abcdefghij' + id, status: 'complete', discarded: id < 2
  }));
  const original = { id: 10 };
  let running = 0;
  let peak = 0;
  const events = [];
  context.chrome.tabs.query = async query => query.active ? [original] : tabs;
  context.chrome.tabs.get = async id => ({ ...tabs[id], discarded: false });
  context.chrome.tabs.update = async id => events.push('activate ' + id);
  context.chrome.scripting.executeScript = async () => [];
  context.chrome.tabs.sendMessage = async (id, message) => {
    peak = Math.max(peak, ++running);
    await new Promise(resolve => setImmediate(resolve));
    running--;
    const retry = id === 2 && !events.includes('done 2');
    events.push('done ' + id);
    runtimeMessageListener({
      type: retry ? 'EXTRACTION_ERROR' : 'EXTRACTION_SUCCESS',
      requestId: message.requestId,
      data: retry ? undefined : sampleMarkdownData(),
      error: { code: 'NO_TRANSCRIPT' }
    }, { id: 'test-extension', frameId: 0, tab: tabs[id] });
  };
  await context.exportAllYouTubeTabs();
  assert.equal(peak, 3);
  assert.deepEqual(events.slice(0, 4).sort(), ['done 2', 'done 3', 'done 4', 'done 5']);
  assert.deepEqual(events.slice(4), [
    'activate 0', 'done 0', 'activate 1', 'done 1', 'activate 2', 'done 2', 'activate 10'
  ]);
});

test('batch skips activation on terminal errors and confirmed missing captions', async () => {
  const tab = { id: 12, status: 'complete', url: 'https://youtu.be/abcdefghijk' };
  const activated = [];
  const attempts = [];
  context.chrome.tabs.query = async query => query.active ? [{ id: 13 }] : [tab];
  context.chrome.tabs.get = async () => tab;
  context.chrome.tabs.update = async id => activated.push(id);
  context.chrome.scripting.executeScript = async () => [];
  for (const code of ['VIDEO_CHANGED', 'OUTPUT_FAILED', 'RATE_LIMITED', 'NO_TRANSCRIPT']) {
    context.chrome.tabs.sendMessage = async (id, message) => {
      attempts.push(message.expectedVideoId);
      runtimeMessageListener({
        type: 'EXTRACTION_ERROR', requestId: message.requestId,
        error: { code, noCaptions: code === 'NO_TRANSCRIPT' }
      }, { id: 'test-extension', frameId: 0, tab });
    };
    await context.exportAllYouTubeTabs();
  }
  assert.deepEqual(activated, []);
  assert.deepEqual(attempts, Array(4).fill('abcdefghijk'));
});

test('activation cannot replace the video originally requested for retry', async () => {
  const tab = { id: 14, status: 'complete', url: 'https://youtu.be/abcdefghijk' };
  const attempts = [];
  context.chrome.tabs.query = async query => query.active ? [{ id: 15 }] : [tab];
  context.chrome.tabs.get = async () => tab;
  context.chrome.tabs.update = async () => { tab.url = 'https://youtu.be/kxpbdFMgPJ4'; };
  context.chrome.scripting.executeScript = async () => [];
  context.chrome.tabs.sendMessage = async (id, message) => {
    attempts.push(message.expectedVideoId);
    throw new Error('Retry in foreground');
  };
  await context.exportAllYouTubeTabs();
  assert.deepEqual(attempts, ['abcdefghijk']);
});

test('tab readiness listens for completion or removal and releases listeners', async () => {
  const { onUpdated, onRemoved } = context.chrome.tabs;
  let reads = 0;
  context.chrome.tabs.get = async () => { reads++; return { status: 'loading' }; };
  const ready = context.waitForTabReady(42);
  const tab = { id: 42, status: 'complete' };
  onUpdated.dispatch(43, { status: 'complete' }, { id: 43 });
  onUpdated.dispatch(42, { status: 'complete' }, tab);
  assert.equal(await ready, tab);
  const closed = context.waitForTabReady(42);
  onRemoved.dispatch(42);
  await assert.rejects(closed, /no longer exists/);
  assert.equal(reads, 2);
  assert.equal(onUpdated.listeners.size, 0);
  assert.equal(onRemoved.listeners.size, 1);
});

test('embed injection and snapshot overlap and stop after one snapshot without captions', async () => {
  const tab = { id: 16, url: 'https://www.youtube.com/embed/abcdefghijk' };
  let reads = 0;
  let snapshots = 0;
  let finishInjection;
  context.chrome.tabs.get = async () => { reads++; return tab; };
  context.chrome.scripting.executeScript = async options => {
    if (options.files) return new Promise(resolve => { finishInjection = resolve; });
    snapshots++;
    finishInjection();
    return [{ result: { videoId: 'abcdefghijk', captionTracks: [] } }];
  };
  context.chrome.tabs.sendMessage = async (id, message) => runtimeMessageListener(
    { type: 'EXTRACTION_SUCCESS', requestId: message.requestId, data: sampleMarkdownData() },
    { id: 'test-extension', frameId: 0, tab }
  );
  assert.equal(await context.executeTranscriptAction(tab), true);
  assert.equal(reads, 1);
  assert.equal(snapshots, 1);
});

test('concurrent batch clicks preserve progress and an outer exception replaces it with a timed error', async () => {
  const tab = { id: 17, status: 'complete', url: 'https://youtu.be/abcdefghijk' };
  const badges = [];
  context.chrome.tabs.query = async () => [tab];
  context.chrome.tabs.get = async () => tab;
  context.chrome.scripting.executeScript = async () => [];
  context.chrome.action.setBadgeText = ({ text }) => badges.push(text);
  context.chrome.tabs.sendMessage = async (id, message) => {
    await context.exportAllYouTubeTabs();
    runtimeMessageListener({ type: 'EXTRACTION_SUCCESS', requestId: message.requestId, data: sampleMarkdownData() },
      { id: 'test-extension', frameId: 0, tab });
  };
  const saved = context.buildBatchSummaryTooltip;
  context.buildBatchSummaryTooltip = () => { throw new Error('summary failed'); };
  try {
    await context.exportAllYouTubeTabs();
    assert.deepEqual(badges, ['0/1', '1/1', '!']);
    assert.equal(vm.runInContext('badgeTimers.has(17)', context), true);
  } finally {
    context.buildBatchSummaryTooltip = saved;
  }
});

test('encodeUtf8Base64 and markdownToDataUrl encode ASCII, UTF-8, and multi-chunk payloads with and without toBase64', () => {
  const samples = [
    '',
    'Hello, world!\nLine 2',
    '日本語テスト 😀 café — résumé',
    'A'.repeat(40000) + '漢😀'.repeat(15000)
  ];

  for (const sample of samples) {
    const expectedBase64 = Buffer.from(sample, 'utf8').toString('base64');
    assert.equal(context.encodeUtf8Base64(sample), expectedBase64);
    assert.equal(
      context.markdownToDataUrl(sample),
      `data:text/markdown;charset=utf-8;base64,${expectedBase64}`
    );
  }

  // Exercise the chunked btoa fallback explicitly by hiding Uint8Array.prototype.toBase64 in the VM realm.
  const savedToBase64 = vm.runInContext('Uint8Array.prototype.toBase64', context);
  vm.runInContext('delete Uint8Array.prototype.toBase64', context);
  try {
    for (const sample of samples) {
      assert.equal(context.encodeUtf8Base64(sample), Buffer.from(sample, 'utf8').toString('base64'));
    }
  } finally {
    if (savedToBase64) {
      context.__savedToBase64 = savedToBase64;
      vm.runInContext('Uint8Array.prototype.toBase64 = __savedToBase64; delete globalThis.__savedToBase64;', context);
    }
  }
});

test('runTranscriptAction downloads Markdown via chrome.downloads, waits for onChanged, and skips downloads for clipboard mode', async () => {
  const tab = { id: 990, status: 'complete', url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4' };
  const downloadCalls = [];
  const badges = [];
  const savedDownload = context.chrome.downloads.download;
  const savedSearch = context.chrome.downloads.search;
  const savedBadge = context.chrome.action.setBadgeText;

  context.chrome.tabs.get = async () => tab;
  context.chrome.scripting.executeScript = async () => [];
  context.chrome.action.setBadgeText = details => badges.push(details);
  context.chrome.action.setBadgeBackgroundColor = () => {};
  context.chrome.action.setTitle = () => {};

  try {
    // 1. Markdown mode downloads UTF-8 base64 data URL and waits for onChanged complete.
    context.chrome.downloads.download = async options => {
      downloadCalls.push(options);
      setTimeout(() => {
        context.chrome.downloads.onChanged.dispatch({ id: 4001, state: { current: 'complete' } });
      }, 5);
      return 4001;
    };
    context.chrome.downloads.search = async () => [{ id: 4001, state: 'in_progress' }];
    context.chrome.tabs.sendMessage = async (tabId, message) => {
      runtimeMessageListener(
        {
          type: 'EXTRACTION_SUCCESS',
          requestId: message.requestId,
          data: {
            mode: 'markdown',
            videoId: 'kxpbdFMgPJ4',
            filename: 'YouTube-Test-日本語-2026-01-01-00-00-00.md',
            markdown: 'Test 日本語\nhttps://www.youtube.com/watch?v=kxpbdFMgPJ4\n\nCue 😀'
          }
        },
        { id: 'test-extension', frameId: 0, tab }
      );
    };

    const result = await context.runTranscriptAction(tab, 'markdown');
    assert.equal(result.ok, true);
    assert.equal(result.filename, 'YouTube-Test-日本語-2026-01-01-00-00-00.md');
    assert.equal(downloadCalls.length, 1);
    assert.equal(downloadCalls[0].filename, 'YouTube-Test-日本語-2026-01-01-00-00-00.md');
    assert.equal(downloadCalls[0].saveAs, false);
    assert.equal(downloadCalls[0].conflictAction, 'uniquify');
    assert.ok(downloadCalls[0].url.startsWith('data:text/markdown;charset=utf-8;base64,'));
    const decoded = Buffer.from(downloadCalls[0].url.split(',')[1], 'base64').toString('utf8');
    assert.equal(decoded, 'Test 日本語\nhttps://www.youtube.com/watch?v=kxpbdFMgPJ4\n\nCue 😀');
    assert.equal(context.chrome.downloads.onChanged.listeners.size, 0, 'onChanged listener must be removed');
    assert.equal(badges.at(-1).text, '✓');

    // 2. Clipboard mode must not invoke chrome.downloads.download.
    downloadCalls.length = 0;
    context.chrome.tabs.sendMessage = async (tabId, message) => {
      runtimeMessageListener(
        { type: 'EXTRACTION_SUCCESS', requestId: message.requestId, data: { mode: 'clipboard', videoId: 'kxpbdFMgPJ4' } },
        { id: 'test-extension', frameId: 0, tab }
      );
    };
    const clipResult = await context.runTranscriptAction(tab, 'clipboard');
    assert.equal(clipResult.ok, true);
    assert.equal(downloadCalls.length, 0);
  } finally {
    context.chrome.downloads.download = savedDownload;
    context.chrome.downloads.search = savedSearch;
    context.chrome.action.setBadgeText = savedBadge;
  }
});

test('download failures (reject, interrupt, invalid payload) report OUTPUT_FAILED and skip batch retry; timeout settles pending', async () => {
  const tab = { id: 991, active: false, status: 'complete', title: 'Fail Video - YouTube', url: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4' };
  const original = { id: 992, active: true, status: 'complete', url: 'https://example.com/' };
  const savedDownload = context.chrome.downloads.download;
  const savedSearch = context.chrome.downloads.search;
  const badges = [];
  const activations = [];

  context.chrome.tabs.query = async query => query.active ? [original] : [tab, original];
  context.chrome.tabs.get = async () => tab;
  context.chrome.tabs.update = async id => activations.push(id);
  context.chrome.scripting.executeScript = async () => [];
  context.chrome.action.setBadgeText = details => badges.push(details);
  context.chrome.action.setBadgeBackgroundColor = () => {};
  context.chrome.action.setTitle = () => {};

  try {
    // 1. downloads.download rejects -> OUTPUT_FAILED, red badge, no batch activation retry.
    context.chrome.downloads.download = async () => { throw new Error('Disk full'); };
    context.chrome.tabs.sendMessage = async (tabId, message) => {
      runtimeMessageListener(
        { type: 'EXTRACTION_SUCCESS', requestId: message.requestId, data: sampleMarkdownData() },
        { id: 'test-extension', frameId: 0, tab }
      );
    };
    const rejected = await context.runTranscriptAction(tab, 'markdown');
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'OUTPUT_FAILED');
    assert.match(rejected.error, /Disk full/);
    assert.equal(badges.at(-1).text, '!');

    await context.exportAllYouTubeTabs();
    assert.deepEqual(activations, [], 'OUTPUT_FAILED from download rejection must not trigger batch retry');

    // 2. onChanged reports interrupted -> OUTPUT_FAILED with reason and cleans up listener.
    context.chrome.downloads.download = async () => {
      setTimeout(() => {
        context.chrome.downloads.onChanged.dispatch({
          id: 4002,
          state: { current: 'interrupted' },
          error: { current: 'FILE_ACCESS_DENIED' }
        });
      }, 5);
      return 4002;
    };
    context.chrome.downloads.search = async () => [{ id: 4002, state: 'in_progress' }];
    const interrupted = await context.runTranscriptAction(tab, 'markdown');
    assert.equal(interrupted.ok, false);
    assert.equal(interrupted.code, 'OUTPUT_FAILED');
    assert.match(interrupted.error, /FILE_ACCESS_DENIED/);
    assert.equal(context.chrome.downloads.onChanged.listeners.size, 0);

    // 3. Missing markdown or path-traversal filename fails with OUTPUT_FAILED before calling downloads.download.
    let downloadInvoked = false;
    context.chrome.downloads.download = async () => { downloadInvoked = true; return 4003; };
    for (const badData of [null, { filename: 'ok.md' }, { filename: '../evil.md', markdown: 'x' }]) {
      context.chrome.tabs.sendMessage = async (tabId, message) => {
        runtimeMessageListener(
          { type: 'EXTRACTION_SUCCESS', requestId: message.requestId, data: badData },
          { id: 'test-extension', frameId: 0, tab }
        );
      };
      const bad = await context.runTranscriptAction(tab, 'markdown');
      assert.equal(bad.ok, false);
      assert.equal(bad.code, 'OUTPUT_FAILED');
    }
    assert.equal(downloadInvoked, false);

    // 4. waitForDownload timeout resolves 'pending' and removes listener cleanly.
    const savedSetTimeout = context.setTimeout;
    context.setTimeout = (cb, delay) => setTimeout(cb, delay);
    try {
      context.chrome.downloads.search = async () => [{ id: 4004, state: 'in_progress' }];
      const state = await context.waitForDownload(4004, 15);
      assert.equal(state, 'pending');
      assert.equal(context.chrome.downloads.onChanged.listeners.size, 0);
    } finally {
      context.setTimeout = savedSetTimeout;
    }
  } finally {
    context.chrome.downloads.download = savedDownload;
    context.chrome.downloads.search = savedSearch;
  }
});
