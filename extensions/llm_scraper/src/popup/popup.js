import { isValidUrl, siteOrigins } from '../shared/utils.js';

const MAX_DEBUG_LINES = 200;
const COPY_FEEDBACK_MS = 2000;
const STATUS_TONES = ['status-info', 'status-success', 'status-error', 'status-warning'];

export function initPopup(doc, chromeApi) {
  let activeTab = null;
  let port = null;
  let starting = false;
  let isRunning = false;
  let statusEpoch = 0;
  let copying = false;
  let copyResetTimer = null;
  let copyRestoreStatus = null;
  let currentTone = 'info';
  const logLines = [];

  function clearCopyResetTimer() {
    if (copyResetTimer !== null) {
      clearTimeout(copyResetTimer);
      copyResetTimer = null;
    }
  }

  function setStatus(text, tone = 'info', { keepCopyRestore = false } = {}) {
    clearCopyResetTimer();
    if (!keepCopyRestore) {
      copyRestoreStatus = null;
    }
    const statusEl = doc.getElementById('status');
    currentTone = tone;
    statusEl.textContent = text;
    if (statusEl.classList) {
      statusEl.classList.remove(...STATUS_TONES);
      if (tone) {
        statusEl.classList.add(`status-${tone}`);
      }
    }
  }

  function renderDebugLog() {
    const dbg = doc.getElementById('debugLog');
    dbg.textContent = logLines.length > 0 ? `${logLines.join('\n')}\n` : '';
    dbg.scrollTop = dbg.scrollHeight;
  }

  function addDebugLog(text) {
    if (text === undefined || text === null) {
      return;
    }
    logLines.push(String(text));
    if (logLines.length > MAX_DEBUG_LINES) {
      logLines.splice(0, logLines.length - MAX_DEBUG_LINES);
    }
    renderDebugLog();
  }

  function readSettings() {
    const maxDepthEl = doc.getElementById('maxDepth');
    return {
      crawlMode: doc.getElementById('crawlMode').checked,
      maxPages: doc.getElementById('maxPages').valueAsNumber,
      maxDepth: maxDepthEl ? maxDepthEl.valueAsNumber : 0,
      concurrency: doc.getElementById('concurrency').valueAsNumber,
      delay: doc.getElementById('delay').valueAsNumber,
    };
  }

  function updateCrawlUi() {
    const crawlMode = doc.getElementById('crawlMode');
    crawlMode.disabled = isRunning || starting;
    const crawlChecked = crawlMode.checked;
    const warning = doc.getElementById('crawlWarning');
    if (warning) {
      warning.hidden = !crawlChecked;
    }
    const crawlSettings = doc.getElementById('crawlSettings');
    if (crawlSettings) {
      crawlSettings.disabled = !crawlChecked || crawlMode.disabled;
    }
  }

  function updateProgress({ processed, total, failed } = {}) {
    const processedEl = doc.getElementById('processed');
    const totalEl = doc.getElementById('total');
    const failedEl = doc.getElementById('failed');
    const progressBar = doc.getElementById('progressBar');

    if (processed !== undefined && total !== undefined) {
      if (processedEl) {
        processedEl.textContent = String(processed);
      }
      if (totalEl) {
        totalEl.textContent = String(total);
      }
      if (progressBar) {
        const numericTotal = Number(total);
        const numericProcessed = Number(processed) || 0;
        const safeMax = numericTotal > 0 ? numericTotal : 1;
        progressBar.max = safeMax;
        progressBar.value = numericTotal > 0 ? Math.max(0, Math.min(numericProcessed, safeMax)) : 0;
      }
    }

    if (failed !== undefined && failedEl) {
      failedEl.textContent = String(failed);
    }
  }

  function updateCopyButton(enabled, tooltip) {
    const copyButton = doc.getElementById('copyButton');
    if (!copyButton) {
      return;
    }
    copyButton.disabled = !enabled;
    copyButton.title =
      tooltip ||
      (enabled ? 'Copy last Markdown output to clipboard' : 'No Markdown output available to copy');
  }

  function applyCopyAvailability({ running = false, hasMarkdown = false, processed = 0 } = {}) {
    if (running) {
      updateCopyButton(false, 'Available after scraping finishes');
      return;
    }
    if (hasMarkdown) {
      updateCopyButton(true);
      return;
    }
    if (Number(processed) > 0) {
      updateCopyButton(false, 'Output is too large to copy; use the downloaded file');
      return;
    }
    updateCopyButton(false, 'No Markdown output available to copy');
  }

  function setRunning(running) {
    isRunning = running;
    updateCrawlUi();
    const validPage = Boolean(activeTab && isValidUrl(activeTab.url));
    doc.getElementById('startButton').disabled = running || !validPage;
    doc.getElementById('stopButton').disabled = !running;
  }

  function applyStatusSnapshot(response, { restoreLogs = false } = {}) {
    starting = false;
    setRunning(Boolean(response.running));
    if (response.status) {
      setStatus(response.status, response.tone);
    }
    updateProgress(response);
    applyCopyAvailability(response);
    if (restoreLogs && Array.isArray(response.logs)) {
      for (const line of response.logs) {
        addDebugLog(line);
      }
    }
  }

  function refreshStatus({ restoreLogs = false } = {}) {
    if (!activeTab || !isValidUrl(activeTab.url)) {
      return;
    }
    const epoch = statusEpoch;
    chromeApi.runtime.sendMessage(
      { action: 'status', tabId: activeTab.id, url: activeTab.url },
      (response) => {
        if (epoch !== statusEpoch || starting) {
          return;
        }
        if (chromeApi.runtime.lastError) {
          const error = chromeApi.runtime.lastError.message || 'Background connection failed';
          starting = false;
          setRunning(false);
          addDebugLog(`Error reading status: ${error}`);
          return;
        }
        if (!response || response.success === false) {
          return;
        }
        applyStatusSnapshot(response, { restoreLogs });
      }
    );
  }

  function connectPort() {
    try {
      port = chromeApi.runtime.connect({ name: 'popup' });
    } catch (error) {
      console.warn('Error connecting to background script:', error.message);
      port = null;
    }

    if (!port || !port.onMessage) {
      addDebugLog('Real-time status updates unavailable - background connection failed');
      return;
    }

    const currentPort = port;
    currentPort.onMessage.addListener((msg) => {
      if (msg.status) {
        setStatus(msg.status, msg.tone);
      }
      if ((msg.processed !== undefined && msg.total !== undefined) || msg.failed !== undefined) {
        updateProgress(msg);
      }
      if (msg.debug) {
        addDebugLog(msg.debug);
      }
      if (msg.done) {
        starting = false;
        setRunning(false);
        applyCopyAvailability({
          running: false,
          hasMarkdown: Boolean(msg.hasMarkdown),
          processed: msg.processed,
        });
      }
    });

    if (currentPort.onDisconnect?.addListener) {
      currentPort.onDisconnect.addListener(() => {
        if (port === currentPort) {
          port = null;
        }
        starting = false;
        addDebugLog('Background connection closed; refreshing status...');
        if (activeTab && isValidUrl(activeTab.url)) {
          refreshStatus({ restoreLogs: false });
        } else {
          setRunning(false);
        }
      });
    }

    if (activeTab && isValidUrl(activeTab.url)) {
      currentPort.postMessage({ action: 'subscribe', tabId: activeTab.id });
    }
  }

  function applyPage(tab) {
    activeTab = tab ?? null;
    if (!activeTab || !isValidUrl(activeTab.url)) {
      setStatus('Open a normal web page first', 'warning');
      doc.getElementById('startButton').disabled = true;
      updateCopyButton(false, 'No Markdown output available to copy');
      return;
    }

    if (port) {
      port.postMessage({ action: 'subscribe', tabId: activeTab.id });
    }

    refreshStatus({ restoreLogs: true });
  }

  doc.getElementById('clearLogButton').addEventListener('click', () => {
    logLines.length = 0;
    renderDebugLog();
  });

  doc.getElementById('crawlMode').addEventListener('change', updateCrawlUi);
  updateCrawlUi();
  updateCopyButton(false, 'No Markdown output available to copy');

  connectPort();

  doc.getElementById('startButton').addEventListener('click', () => {
    if (starting || isRunning) {
      return;
    }
    if (!activeTab || !isValidUrl(activeTab.url)) {
      setStatus('Open a normal web page first', 'warning');
      addDebugLog('Error: No active tab found');
      return;
    }

    statusEpoch += 1;
    starting = true;
    doc.getElementById('startButton').disabled = true;

    updateCrawlUi();
    const settings = readSettings();
    const tabId = activeTab.id;
    const startingUrl = activeTab.url;

    function startTask(granted) {
      if (chromeApi.runtime.lastError || !granted) {
        if (settings.crawlMode) {
          chromeApi.runtime.sendMessage({ action: 'cancel-armed-crawl', tabId }, () => {});
        }
        starting = false;
        setRunning(false);
        addDebugLog('Site access was not granted');
        setStatus('Site access was not granted', 'warning');
        return;
      }

      if (!port) {
        connectPort();
      }

      setRunning(true);
      updateCopyButton(false, 'Available after scraping finishes');
      updateProgress({ processed: 0, total: 0, failed: 0 });
      addDebugLog('User pressed Start.');
      chromeApi.runtime.sendMessage(
        { action: 'start', tabId, startingUrl, settings },
        (response) => {
          starting = false;
          if (chromeApi.runtime.lastError) {
            const error = chromeApi.runtime.lastError.message || 'Background connection failed';
            setRunning(false);
            addDebugLog(`Error starting task: ${error}`);
            setStatus(`Error starting task: ${error}`, 'error');
            return;
          }
          if (response?.alreadyStarted) {
            refreshStatus();
            return;
          }
          if (response?.success) {
            return;
          }
          const error = response?.error || 'Unknown background error';
          addDebugLog(`Error starting task: ${error}`);
          setStatus(`Error starting task: ${error}`, 'error');
          if (error === 'A task already exists for this tab') {
            refreshStatus({ restoreLogs: false });
            return;
          }
          setRunning(false);
        }
      );
    }

    if (settings.crawlMode) {
      const origins = siteOrigins(startingUrl);
      // The prompt can close this popup. Keep request() in the click handler.
      chromeApi.runtime.sendMessage(
        { action: 'arm-crawl', tabId, url: startingUrl, settings, origins },
        () => {}
      );
      chromeApi.permissions.request({ origins }, startTask);
    } else {
      startTask(true);
    }
  });

  doc.getElementById('stopButton').addEventListener('click', () => {
    if (!activeTab) {
      addDebugLog('Error: No active tab found');
      setStatus('Error: No active tab found', 'error');
      return;
    }

    chromeApi.runtime.sendMessage({ action: 'stop', tabId: activeTab.id }, (response) => {
      if (chromeApi.runtime.lastError) {
        const error = chromeApi.runtime.lastError.message || 'Background connection failed';
        addDebugLog(`Error stopping task: ${error}`);
        setStatus(`Error stopping task: ${error}`, 'error');
        return;
      }
      if (response?.success) {
        addDebugLog('Stop requested by user.');
        return;
      }
      const error = response?.error || 'Unknown background error';
      if (error === 'No active task') {
        setRunning(false);
        setStatus('Ready');
        addDebugLog('Task is no longer running.');
        refreshStatus({ restoreLogs: false });
        return;
      }
      addDebugLog(`Error stopping task: ${error}`);
      setStatus(`Error stopping task: ${error}`, 'error');
    });
  });

  const copyButton = doc.getElementById('copyButton');
  if (copyButton) {
    copyButton.addEventListener('click', () => {
      if (copying || !activeTab || typeof activeTab.id !== 'number') {
        return;
      }
      copying = true;
      chromeApi.runtime.sendMessage(
        { action: 'get-last-markdown', tabId: activeTab.id, url: activeTab.url },
        (response) => {
          if (chromeApi.runtime.lastError) {
            copying = false;
            const error = chromeApi.runtime.lastError.message || 'Background connection failed';
            addDebugLog(`Error copying Markdown: ${error}`);
            setStatus(`Error copying Markdown: ${error}`, 'error');
            return;
          }
          if (!response?.success || typeof response.markdown !== 'string') {
            copying = false;
            const error = response?.error || 'No copyable output available';
            updateCopyButton(false, error);
            addDebugLog(`Copy failed: ${error}`);
            setStatus(error, 'warning');
            return;
          }

          const clipboard =
            doc.defaultView?.navigator?.clipboard ?? globalThis.navigator?.clipboard;
          if (!clipboard || typeof clipboard.writeText !== 'function') {
            copying = false;
            addDebugLog('Error copying Markdown: Clipboard API unavailable');
            setStatus('Clipboard access is unavailable', 'error');
            return;
          }

          Promise.resolve()
            .then(() => clipboard.writeText(response.markdown))
            .then(() => {
              const statusEl = doc.getElementById('status');
              if (copyRestoreStatus === null) {
                copyRestoreStatus = { text: statusEl.textContent, tone: currentTone };
              }
              const restoreStatus = copyRestoreStatus;
              setStatus('Copied to clipboard', 'success', { keepCopyRestore: true });
              addDebugLog('Copied Markdown to clipboard.');
              copyResetTimer = setTimeout(() => {
                copyResetTimer = null;
                const targetStatus = copyRestoreStatus ?? restoreStatus;
                copyRestoreStatus = null;
                if (statusEl.textContent === 'Copied to clipboard' && targetStatus !== null) {
                  setStatus(targetStatus.text, targetStatus.tone);
                }
              }, COPY_FEEDBACK_MS);
              if (typeof copyResetTimer?.unref === 'function') {
                copyResetTimer.unref();
              }
            })
            .catch((error) => {
              const reason = error?.message || 'Clipboard write failed';
              addDebugLog(`Error copying Markdown: ${reason}`);
              setStatus(`Error copying Markdown: ${reason}`, 'error');
            })
            .finally(() => {
              copying = false;
            });
        }
      );
    });
  }

  chromeApi.tabs
    .query({ active: true, currentWindow: true })
    .then((tabs) => {
      applyPage(tabs?.[0]);
    })
    .catch((error) => {
      addDebugLog(`Error subscribing to updates: ${error.message}`);
    });
}

if (typeof document !== 'undefined' && document.getElementById('startButton')) {
  initPopup(document, chrome);
}
