if (typeof globalThis.YTTranscriptUrl === 'undefined' && typeof importScripts === 'function') {
  importScripts('lib/youtube-url.js');
}
if (typeof globalThis.YTDevReload === 'undefined' && typeof importScripts === 'function') {
  importScripts('lib/dev-reload.js');
}

// Track active operations per tab to prevent conflicts
const activeOperations = new Map();

// Track pending extraction promises for event-driven communication
const pendingExtractions = new Map();
const badgeTimers = new Map();

const PLAYER_SNAPSHOT_TIMEOUT_MS = 5000;
const DOWNLOAD_WAIT_MS = 20000;
const YOUTUBE_DOCUMENT_URL_PATTERNS = [
  'https://youtube.com/*',
  'https://www.youtube.com/*',
  'https://m.youtube.com/*',
  'https://youtu.be/*'
];

let nextRequestId = 0;
let batchExportInProgress = false;
let progressTabId = null;
const NON_RETRYABLE = new Set([
  'ALREADY_RUNNING', 'NO_VIDEO', 'TAB_CLOSED', 'VIDEO_CHANGED', 'OUTPUT_FAILED', 'RATE_LIMITED'
]);

function createContextMenuItem(properties) {
  chrome.contextMenus.create(properties, () => {
    const lastError = chrome.runtime?.lastError;
    if (lastError) {
      console.warn('Context menu registration failed:', lastError.message || lastError);
    }
  });
}

function registerContextMenus() {
  if (!chrome.contextMenus?.removeAll || !chrome.contextMenus?.create) {
    return;
  }

  chrome.contextMenus.removeAll(() => {
    createContextMenuItem({
      id: 'yt-export-current',
      title: 'Export This Tab Transcript (Markdown)',
      contexts: ['action']
    });
    createContextMenuItem({
      id: 'yt-copy-current',
      title: 'Copy This Tab Transcript to Clipboard',
      contexts: ['action']
    });
    createContextMenuItem({
      id: 'yt-export-all',
      title: 'Export All Open YouTube Transcripts',
      contexts: ['action']
    });
    createContextMenuItem({
      id: 'yt-page-export-current',
      title: 'Export YouTube Transcript (Markdown)',
      contexts: ['page'],
      documentUrlPatterns: YOUTUBE_DOCUMENT_URL_PATTERNS
    });
    createContextMenuItem({
      id: 'yt-page-copy-current',
      title: 'Copy YouTube Transcript to Clipboard',
      contexts: ['page'],
      documentUrlPatterns: YOUTUBE_DOCUMENT_URL_PATTERNS
    });
  });
}

// Initialize extension menus when installed, updated, or started
chrome.runtime?.onInstalled?.addListener(() => {
  console.log('YouTube Transcript extension loaded');
  registerContextMenus();
});

chrome.runtime?.onStartup?.addListener(() => {
  registerContextMenus();
});

globalThis.YTDevReload?.installDevReload?.({
  isBusy: () => activeOperations.size > 0 || batchExportInProgress,
});

// Handle direct click on extension icon - export all YouTube tabs
chrome.action.onClicked.addListener(() => {
  void exportAllYouTubeTabs();
});

// Handle context menu interactions from extension icon and YouTube pages
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'yt-export-current' || info.menuItemId === 'yt-page-export-current') {
    if (tab) {
      void executeTranscriptAction(tab, 'markdown');
    }
  } else if (info.menuItemId === 'yt-copy-current' || info.menuItemId === 'yt-page-copy-current') {
    if (tab) {
      void executeTranscriptAction(tab, 'clipboard');
    }
  } else if (info.menuItemId === 'yt-export-all') {
    void exportAllYouTubeTabs();
  }
});

async function handleCommand(command, tab) {
  if (command === 'export-all') {
    await exportAllYouTubeTabs();
    return;
  }

  if (command !== 'export-current' && command !== 'copy-current') {
    return;
  }

  let targetTab = tab;
  if (!targetTab || typeof targetTab.id !== 'number') {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    targetTab = activeTab;
  }

  if (!targetTab) {
    return;
  }

  const mode = command === 'copy-current' ? 'clipboard' : 'markdown';
  await executeTranscriptAction(targetTab, mode);
}

// Handle optional keyboard commands configured in chrome://extensions/shortcuts
chrome.commands?.onCommand?.addListener((command, tab) => {
  void handleCommand(command, tab);
});


// Main function to execute transcript extraction with structured result
async function runTranscriptAction(tab, mode = 'markdown', {
  showTabBadge = true,
  expectedVideoId = globalThis.YTTranscriptUrl.extractVideoId(tab?.url),
  readyTab
} = {}) {
  if (!tab || typeof tab.id !== 'number') {
    return { ok: false, code: 'INVALID_TAB', error: 'Invalid tab', filename: null };
  }

  const tabId = tab.id;
  let liveTab;
  try {
    liveTab = readyTab ?? await chrome.tabs.get(tabId);
  } catch (error) {
    return {
      ok: false,
      code: 'TAB_CLOSED',
      error: error?.message || 'Tab no longer exists',
      filename: null
    };
  }

  if (!liveTab?.url) {
    const message = 'Export failed; tab URL is unavailable';
    if (showTabBadge) {
      showBadge(tabId, '!', '#FF0000', 3000, message);
    }
    return { ok: false, code: 'NO_VIDEO', error: message, filename: null };
  }

  const liveVideoId = globalThis.YTTranscriptUrl.extractVideoId(liveTab.url);
  if (!liveVideoId) {
    const message = 'Export failed; open a supported YouTube video and try again';
    if (showTabBadge) {
      showBadge(tabId, '!', '#FF0000', 3000, message);
    }
    return { ok: false, code: 'NO_VIDEO', error: message, filename: null };
  }

  if (expectedVideoId && liveVideoId !== expectedVideoId) {
    const message = 'Video changed before extraction';
    if (showTabBadge) showBadge(tabId, '!', '#FF0000', 3000, message);
    return { ok: false, code: 'VIDEO_CHANGED', error: message, filename: null };
  }

  if (activeOperations.has(tabId)) {
    if (showTabBadge) {
      showBadge(tabId, '...', '#FFA500');
    }
    return {
      ok: false,
      code: 'ALREADY_RUNNING',
      error: 'Extraction already in progress',
      filename: null
    };
  }

  const extractionMode = mode === 'clipboard' ? 'clipboard' : 'markdown';
  activeOperations.set(tabId, extractionMode);

  let extractionPromise = null;

  try {
    if (showTabBadge) {
      showBadge(tabId, '...', '#808080');
    }

    const [, snapshot] = await Promise.all([
      chrome.scripting.executeScript({
        target: { tabId },
        files: ['lib/youtube-url.js', 'lib/transcript-parser.js', 'content.js']
      }),
      readPlayerSnapshot(liveTab)
    ]);
    const requestId = ++nextRequestId;
    extractionPromise = waitForExtraction(tabId, 45000, requestId);

    await chrome.tabs.sendMessage(tabId, {
      type: 'START_EXTRACTION',
      mode: extractionMode,
      snapshot,
      expectedVideoId: liveVideoId,
      requestId
    });

    const data = await extractionPromise;
    if (extractionMode === 'markdown') {
      await downloadMarkdown(data?.markdown, data?.filename);
    }
    if (showTabBadge) {
      showBadge(tabId, '✓', '#4CAF50', 2000);
    }
    return {
      ok: true,
      code: null,
      error: null,
      filename: data?.filename || null
    };
  } catch (error) {
    if (extractionPromise) {
      settlePendingExtraction(tabId, error);
      await extractionPromise.catch(() => {});
    }

    const errorMessage = error?.message || 'Extraction failed';
    const errorCode = error?.code || 'EXTRACTION_FAILED';
    console.error('Transcript action failed');
    if (showTabBadge && errorCode !== 'TAB_CLOSED') {
      showBadge(tabId, '!', '#FF0000', 10000, errorMessage);
    }
    activeOperations.delete(tabId);
    return {
      ok: false,
      code: errorCode,
      noCaptions: error?.noCaptions === true,
      error: errorMessage,
      filename: null
    };
  } finally {
    if (!pendingExtractions.has(tabId)) {
      activeOperations.delete(tabId);
    }
  }
}

async function executeTranscriptAction(tab, mode = 'markdown') {
  const result = await runTranscriptAction(tab, mode);
  return result.ok;
}

// Handle messages from content script
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (
    !message ||
    typeof message !== 'object' ||
    sender?.id !== chrome.runtime.id ||
    sender.frameId !== 0 ||
    typeof sender.tab?.id !== 'number'
  ) {
    return;
  }

  if (message.type !== 'EXTRACTION_SUCCESS' && message.type !== 'EXTRACTION_ERROR') {
    return;
  }

  const tabId = sender.tab.id;
  const pending = pendingExtractions.get(tabId);
  if (!pending) return;
  if (pending.requestId != null) {
    if (message.requestId !== pending.requestId) return;
  } else if (message.requestId != null || !isSupportedYouTubeVideoUrl(sender.url || sender.tab.url)) {
    return;
  }

  switch (message.type) {
    case 'EXTRACTION_SUCCESS':
      settlePendingExtraction(tabId, null, message.data || null);
      sendResponse?.({ ok: true });
      break;

    case 'EXTRACTION_ERROR': {
      const err = new Error(message.error?.message || 'Extraction failed');
      err.code = message.error?.code || 'EXTRACTION_FAILED';
      err.noCaptions = message.error?.noCaptions === true;
      activeOperations.delete(tabId);
      settlePendingExtraction(tabId, err);
      sendResponse?.({ ok: true });
      break;
    }
  }
});

chrome.runtime.onConnect.addListener(port => {
  if (
    !port ||
    port.sender?.id !== chrome.runtime.id ||
    port.sender.frameId !== 0 ||
    typeof port.sender.tab?.id !== 'number' ||
    port.name !== 'yt-transcript' ||
    !isSupportedYouTubeVideoUrl(port.sender.url || port.sender.tab.url)
  ) {
    port?.disconnect?.();
    return;
  }
  const tabId = port.sender.tab.id;
  const pending = pendingExtractions.get(tabId);
  port.onMessage.addListener(() => { /* Messages reset the worker idle timer. */ });
  port.onDisconnect.addListener(() => {
    if (pending && pendingExtractions.get(tabId) === pending) {
      settlePendingExtraction(tabId, new Error('Extraction interrupted'));
    }
  });
});

function showBadge(tabId, text, color, duration = 0, title) {
  clearTimeout(badgeTimers.get(tabId));
  badgeTimers.delete(tabId);
  void Promise.resolve(chrome.action.setBadgeText({ text, tabId })).catch(() => {});
  void Promise.resolve(chrome.action.setBadgeBackgroundColor({ color, tabId })).catch(() => {});
  void Promise.resolve(chrome.action.setTitle({ tabId, title: title || chrome.runtime.getManifest().action.default_title })).catch(() => {});
  if (duration) badgeTimers.set(tabId, setTimeout(() => clearBadge(tabId), duration));
}

function clearBadge(tabId) {
  clearTimeout(badgeTimers.get(tabId));
  badgeTimers.delete(tabId);
  void Promise.resolve(chrome.action.setBadgeText({ text: '', tabId })).catch(() => {});
  void Promise.resolve(chrome.action.setTitle({ tabId, title: chrome.runtime.getManifest().action.default_title })).catch(() => {});
}

// Clean up when tab is closed
chrome.tabs.onRemoved.addListener((tabId) => {
  activeOperations.delete(tabId);
  clearTimeout(badgeTimers.get(tabId));
  badgeTimers.delete(tabId);
  const closedError = new Error('Tab closed');
  closedError.code = 'TAB_CLOSED';
  settlePendingExtraction(tabId, closedError);
});

function formatProgressBadge(done, total) {
  const ratio = `${done}/${total}`;
  return ratio.length <= 4 ? ratio : String(done).slice(0, 4);
}

function formatTabLabel(tab) {
  const rawTitle = typeof tab?.title === 'string'
    ? tab.title.replace(/^\(\d+\+?\)\s*/, '').replace(/\s*-\s*YouTube$/, '').trim()
    : '';
  if (rawTitle) {
    return rawTitle.length > 60 ? `${rawTitle.slice(0, 57)}...` : rawTitle;
  }
  const videoId = globalThis.YTTranscriptUrl.extractVideoId(tab?.url);
  return videoId ? `Video ${videoId}` : `Tab ${tab?.id ?? '?'}`;
}

function buildBatchSummaryTooltip(successCount, totalCount, duplicateCount, failures) {
  const lines = [`${successCount} of ${totalCount} transcripts exported`];
  if (duplicateCount > 0) {
    lines.push(`Skipped ${duplicateCount} duplicate ${duplicateCount === 1 ? 'video' : 'videos'}`);
  }
  if (failures.length > 0) {
    const maxShown = 3;
    for (const item of failures.slice(0, maxShown)) {
      lines.push(`- ${item.title}: ${item.reason}`);
    }
    if (failures.length > maxShown) {
      lines.push(`+${failures.length - maxShown} more`);
    }
  }
  return lines.join('\n');
}

// Export transcripts from all open YouTube tabs
async function exportAllYouTubeTabs() {
  if (batchExportInProgress) {
    try {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (batchExportInProgress && typeof activeTab?.id === 'number' && activeTab.id !== progressTabId) {
        showBadge(activeTab.id, '⏳', '#0066CC', 2000, 'Batch export already in progress');
      }
    } catch {
      // Ignore if active tab cannot be queried.
    }
    return;
  }

  batchExportInProgress = true;
  let originallyActiveTabs = [];
  let changedActiveTab = false;

  try {
    // Query all tabs and deduplicate YouTube videos
    const tabs = await chrome.tabs.query({});
    const { targets: youtubeTabs, duplicateCount } = globalThis.YTTranscriptUrl.planBatchTabs(tabs);
    originallyActiveTabs = await chrome.tabs.query({ active: true });

    if (youtubeTabs.length === 0) {
      // No YouTube tabs found - show error on current tab if possible
      const [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (currentTab) {
        showBadge(currentTab.id, '!', '#FF0000', 3000, 'No open YouTube videos to export');
      }
      return;
    }

    // Show initial processing state on current tab
    const [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    progressTabId = currentTab?.id;
    const showProgress = completed => {
      if (currentTab) {
        showBadge(
          currentTab.id,
          formatProgressBadge(completed, youtubeTabs.length),
          '#0066CC',
          0,
          `Exporting ${completed} of ${youtubeTabs.length} transcripts...`
        );
      }
    };
    showProgress(0);

    let successCount = 0;
    const failures = [];
    const loaded = [];
    const foreground = [];
    for (const tab of youtubeTabs) {
      const job = { tab, expectedVideoId: globalThis.YTTranscriptUrl.extractVideoId(tab.url) };
      if (tab.discarded || tab.status !== 'complete') foreground.push(job);
      else loaded.push(job);
    }

    async function processTab(job, activate) {
      const { tab, expectedVideoId } = job;
      const showTabBadge = tab.id !== currentTab?.id;
      try {
        if (activeOperations.has(tab.id)) throw new Error('Extraction already in progress');
        let readyTab;
        if (activate) {
          await chrome.tabs.update(tab.id, { active: true });
          changedActiveTab = true;
          readyTab = await waitForTabReady(tab.id);
        }

        const result = await runTranscriptAction(tab, 'markdown', { showTabBadge, expectedVideoId, readyTab });
        if (result.ok) {
          successCount++;
        } else if (!activate && !tab.active && !NON_RETRYABLE.has(result.code) &&
                   !(result.code === 'NO_TRANSCRIPT' && result.noCaptions)) {
          foreground.push(job);
          return;
        } else {
          failures.push({ title: formatTabLabel(tab), reason: result.error || 'Extraction failed' });
        }
      } catch (error) {
        const reason = error?.message || 'Tab closed or failed to load';
        failures.push({ title: formatTabLabel(tab), reason });
        if (showTabBadge && !activeOperations.has(tab.id)) {
          showBadge(tab.id, '!', '#FF0000', 10000, reason);
        }
      }
      showProgress(successCount + failures.length);
    }

    // Share a queue across workers. Only the foreground phase can switch tabs.
    const queue = loaded.values();
    async function worker() {
      for (const job of queue) await processTab(job, false);
    }
    await Promise.all(Array.from({ length: Math.min(3, loaded.length) }, worker));
    for (const job of foreground) await processTab(job, true);

    const failCount = failures.length;
    // Show final summary on current tab
    if (currentTab) {
      console.log(`Export complete: ${successCount} succeeded, ${failCount} failed out of ${youtubeTabs.length} YouTube tabs`);

      const summaryColor = successCount === 0
        ? '#FF0000'
        : (failCount > 0 ? '#FFA500' : '#4CAF50');
      const summaryTitle = buildBatchSummaryTooltip(
        successCount,
        youtubeTabs.length,
        duplicateCount,
        failures
      );

      showBadge(
        currentTab.id,
        successCount ? String(successCount).slice(0, 4) : '!',
        summaryColor,
        10000,
        summaryTitle
      );
    }

  } catch (error) {
    console.error('Error in exportAllYouTubeTabs:', error);
    if (progressTabId != null) showBadge(progressTabId, '!', '#FF0000', 10000, 'Batch export failed');
  } finally {
    for (const tab of changedActiveTab ? originallyActiveTabs : []) {
      if (typeof tab.id !== 'number') {
        continue;
      }

      try {
        await chrome.tabs.update(tab.id, { active: true });
      } catch (error) {
        // The tab or its window may have closed during export.
      }
    }

    progressTabId = null;
    batchExportInProgress = false;
  }
}

// Subscribe before reading the tab so completion or removal cannot race the read.
function waitForTabReady(tabId, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const finish = (tab, error) => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      if (error) reject(error);
      else resolve(tab);
    };
    const onUpdated = (id, change, tab) => {
      if (id === tabId && change.status === 'complete') finish(tab);
    };
    const onRemoved = id => {
      if (id === tabId) finish(null, new Error('Tab no longer exists'));
    };
    const timer = setTimeout(() => finish(null, new Error('Tab failed to load within timeout')), timeout);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.tabs.get(tabId).then(tab => {
      if (tab.status === 'complete') finish(tab);
    }, () => onRemoved(tabId));
  });
}

function settlePendingExtraction(tabId, error = null, result = undefined) {
  const entry = pendingExtractions.get(tabId);
  if (!entry) {
    return;
  }

  const { resolve, reject, timeoutId } = entry;
  clearTimeout(timeoutId);
  pendingExtractions.delete(tabId);

  if (error === null) {
    resolve(result);
    return;
  }

  const rejectionReason = error instanceof Error ? error : new Error(String(error));
  reject(rejectionReason);
}

function encodeUtf8Base64(text) {
  const bytes = new TextEncoder().encode(text);
  if (typeof bytes.toBase64 === 'function') {
    return bytes.toBase64();
  }
  const CHUNK_SIZE = 0x8000;
  const parts = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + CHUNK_SIZE)));
  }
  return btoa(parts.join(''));
}

function markdownToDataUrl(markdown) {
  return `data:text/markdown;charset=utf-8;base64,${encodeUtf8Base64(markdown)}`;
}

function waitForDownload(id, timeoutMs = DOWNLOAD_WAIT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, state) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      chrome.downloads?.onChanged?.removeListener(onChanged);
      if (error) {
        reject(error);
      } else {
        resolve(state);
      }
    };
    const check = (state, reason) => {
      if (state === 'complete') {
        finish(null, 'complete');
      } else if (state === 'interrupted') {
        const err = new Error(`Download failed (${reason || 'unknown reason'})`);
        err.code = 'OUTPUT_FAILED';
        finish(err);
      }
    };
    const onChanged = (delta) => {
      if (delta?.id === id && delta.state) {
        check(delta.state.current, delta.error?.current);
      }
    };
    const timer = setTimeout(() => finish(null, 'pending'), timeoutMs);
    chrome.downloads?.onChanged?.addListener(onChanged);
    if (typeof chrome.downloads?.search === 'function') {
      Promise.resolve(chrome.downloads.search({ id }))
        .then((items) => {
          const item = items?.[0];
          if (item) {
            check(item.state, item.error);
          }
        })
        .catch(() => undefined);
    }
  });
}

async function downloadMarkdown(markdown, filename, timeoutMs = DOWNLOAD_WAIT_MS) {
  if (
    typeof markdown !== 'string' ||
    typeof filename !== 'string' ||
    !filename ||
    /[/\\]/.test(filename)
  ) {
    const err = new Error('Missing or invalid transcript download payload');
    err.code = 'OUTPUT_FAILED';
    throw err;
  }
  if (typeof chrome.downloads?.download !== 'function') {
    const err = new Error('Chrome downloads API is unavailable');
    err.code = 'OUTPUT_FAILED';
    throw err;
  }

  const url = markdownToDataUrl(markdown);
  let downloadId;
  try {
    downloadId = await chrome.downloads.download({
      url,
      filename,
      conflictAction: 'uniquify',
      saveAs: false
    });
  } catch (error) {
    if (/filename/i.test(error?.message || '')) {
      try {
        downloadId = await chrome.downloads.download({
          url,
          filename: `YouTube-transcript-${Date.now()}.md`,
          conflictAction: 'uniquify',
          saveAs: false
        });
      } catch (retryError) {
        const err = new Error(retryError?.message || 'Download failed');
        err.code = 'OUTPUT_FAILED';
        throw err;
      }
    } else {
      const err = new Error(error?.message || 'Download failed');
      err.code = 'OUTPUT_FAILED';
      throw err;
    }
  }

  if (typeof downloadId !== 'number') {
    const err = new Error('Download did not start');
    err.code = 'OUTPUT_FAILED';
    throw err;
  }

  if (typeof chrome.downloads.onChanged?.addListener !== 'function') {
    return 'started';
  }

  return waitForDownload(downloadId, timeoutMs);
}

function isSupportedYouTubeVideoUrl(tabUrl) {
  return globalThis.YTTranscriptUrl.isSupportedYouTubeVideoUrl(tabUrl);
}

// Helper function to wait for extraction to complete
function waitForExtraction(tabId, timeout = 30000, requestId = null) { // Default 30 seconds
  return new Promise((resolve, reject) => {
    // Set up timeout
    const timeoutId = setTimeout(() => {
      pendingExtractions.delete(tabId);
      activeOperations.delete(tabId); // Clean up operation
      reject(new Error('Extraction timeout'));
    }, timeout);
    
    // Store promise resolvers for event-driven completion
    pendingExtractions.set(tabId, { resolve, reject, timeoutId, requestId });
  });
}

async function readPlayerSnapshot(liveTab, timeoutMs = PLAYER_SNAPSHOT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  const tabId = liveTab.id;
  const attempts = new URL(liveTab.url).pathname.startsWith('/embed/') ? 6 : 1;
  let snapshot = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return snapshot;
    }

    let timeoutId = null;
    let timedOut = false;
    try {
      const scriptPromise = Promise.resolve().then(() =>
        chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: playerSnapshot })
      );
      const results = await Promise.race([
        scriptPromise,
        new Promise(resolve => {
          timeoutId = setTimeout(() => {
            timedOut = true;
            resolve(null);
          }, remainingMs);
        })
      ]);
      if (timedOut) {
        scriptPromise.catch(() => {});
        return snapshot;
      }
      snapshot = results?.[0]?.result || null;
      if (snapshot?.hasTranscriptRows) return null;
    } catch {
      return null;
    } finally {
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
      }
    }

    if (snapshot !== null) break;
    if (attempt + 1 < attempts) {
      const sleepMs = Math.min(500, deadline - Date.now());
      if (sleepMs <= 0) break;
      await new Promise(resolve => setTimeout(resolve, sleepMs));
    }
  }
  return snapshot;
}

function playerSnapshot() {
  const player = document.querySelector('#movie_player');
  const response = player?.getPlayerResponse?.() ||
    document.querySelector('ytd-player')?.player_?.getPlayerResponse?.() ||
    player?.player_?.getPlayerResponse?.() || window.ytInitialPlayerResponse;
  if (!response?.videoDetails) {
    if (!window.location.pathname.startsWith('/embed/')) return null;
    // Embed pages can expose rows before the player API is ready.
    const row = document.querySelector(
      'ytd-engagement-panel-section-list-renderer:not([visibility="ENGAGEMENT_PANEL_VISIBILITY_HIDDEN"]) :is(transcript-segment-view-model, ytd-transcript-segment-renderer)'
    );
    return row?.textContent?.trim() ? { hasTranscriptRows: true } : null;
  }
  const details = response.videoDetails;
  const micro = response.microformat?.playerMicroformatRenderer || {};
  function params(root) {
    if (!root || typeof root !== 'object') return null;
    const seen = new Set();
    const queue = [root];
    let visited = 0;
    for (let i = 0; i < queue.length && visited < 50000; i++) {
      const value = queue[i];
      if (!value || typeof value !== 'object' || seen.has(value)) continue;
      seen.add(value);
      visited++;
      const found = value.getTranscriptEndpoint?.params || value.videoDescriptionTranscriptSectionRenderer?.openTranscriptCommand?.serializedShareEntity;
      if (typeof found === 'string' && found) return found;
      const children = Object.values(value);
      for (let j = 0; j < children.length; j++) {
        const child = children[j];
        if (child && typeof child === 'object' && !seen.has(child)) {
          queue.push(child);
        }
      }
    }
    return null;
  }
  const initialData = window.ytInitialData;
  const initialVideoId = initialData?.currentVideoEndpoint?.watchEndpoint?.videoId;
  const validInitialData = initialData && (!initialVideoId || initialVideoId === details.videoId)
    ? initialData
    : null;
  return {
    videoId: details.videoId, title: details.title, author: details.author,
    channelId: details.channelId, shortDescription: details.shortDescription,
    publishDate: details.publishDate || micro.publishDate || micro.uploadDate,
    captionTracks: (response.captions?.playerCaptionsTracklistRenderer?.captionTracks || []).slice(0, 20)
      .map(({ baseUrl, languageCode, kind }) => ({ baseUrl, languageCode, kind })),
    transcriptParams: params(validInitialData) || params(response)
  };
}
