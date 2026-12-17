(function() {
  'use strict';

  // Check if we've already set up the listener
  if (window.__ytTranscriptExtractorInitialized) {
    return;
  }
  window.__ytTranscriptExtractorInitialized = true;

  const urlHelpers = globalThis.YTTranscriptUrl;
  const parserHelpers = globalThis.YTTranscriptParser;
  if (!urlHelpers || !parserHelpers) {
    throw new Error('Required transcript helper libraries are not loaded');
  }

  const {
    normalizeVideoId,
    extractVideoId: extractVideoIdFromUrl,
    isAllowedCaptionUrl
  } = urlHelpers;

  const {
    extractJsonBlock,
    findTranscriptParams,
    getInitialDataVideoId,
    extractTextFromJson3,
    extractTextFromInnertube,
    rankCaptionTracks,
    decodeXmlEntities,
    cleanTranscriptLine,
    extractTranscriptFromVisibleText,
    formatPublishDate,
    formatOutput,
    sanitizeFilename
  } = parserHelpers;
  
  // Track if extraction is currently running
  let extractionInProgress = false;

  // Cache expensive lookups for the current extraction lifecycle
  let cachedPlayerResponse = null;
  let cachedYouTubeConfig = null;
  let cachedInitialData = null;
  let cachedInlineScriptTexts = null;
  let currentSnapshot = null;

  const NETWORK_TIMEOUT_MS = 10000;
  
  // Custom error class
  class ExtensionError extends Error {
    constructor(message, code) {
      super(message);
      this.code = code;
      this.name = 'ExtensionError';
    }
  }
  
  // Fetch from YouTube with a bounded wait.
  async function fetchWithTimeout(url, options = {}, timeoutMs = NETWORK_TIMEOUT_MS) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        ...options,
        signal: controller.signal,
        redirect: 'error'
      });
      if (!response.ok) return response;
      const body = await response.text();
      return { ok: response.ok, status: response.status, text: async () => body, json: async () => JSON.parse(body) };
    } catch (error) {
      if (error.name === 'AbortError') {
        throw new ExtensionError(`Network request timed out after ${timeoutMs / 1000} seconds`, 'NETWORK_TIMEOUT');
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }
  
  // Accessibility: Screen reader announcements
  let ariaAnnouncer = null;
  let ariaAnnounceTimer = null;

  async function sendRuntimeMessage(payload) {
    try {
      return await chrome.runtime.sendMessage(payload);
    } catch {
      // Ignore send errors when the extension context is already gone.
      return null;
    }
  }

  function announceToScreenReader(message, priority = 'polite') {
    if (!document.body) {
      return;
    }

    // Create announcer element if missing or detached from the document
    if (!ariaAnnouncer || !ariaAnnouncer.isConnected) {
      ariaAnnouncer = document.createElement('div');
      ariaAnnouncer.id = 'yt-transcript-announcer';
      ariaAnnouncer.setAttribute('aria-live', priority);
      ariaAnnouncer.setAttribute('aria-atomic', 'true');
      ariaAnnouncer.setAttribute('role', 'status');
      ariaAnnouncer.style.position = 'absolute';
      ariaAnnouncer.style.left = '-10000px';
      ariaAnnouncer.style.width = '1px';
      ariaAnnouncer.style.height = '1px';
      ariaAnnouncer.style.overflow = 'hidden';
      document.body.appendChild(ariaAnnouncer);
    }

    // Update priority if changed
    if (ariaAnnouncer.getAttribute('aria-live') !== priority) {
      ariaAnnouncer.setAttribute('aria-live', priority);
    }

    if (ariaAnnounceTimer !== null) {
      clearTimeout(ariaAnnounceTimer);
      ariaAnnounceTimer = null;
    }

    // Announce message
    ariaAnnouncer.textContent = '';
    const targetAnnouncer = ariaAnnouncer;
    ariaAnnounceTimer = setTimeout(() => {
      ariaAnnounceTimer = null;
      if (targetAnnouncer.isConnected !== false) {
        targetAnnouncer.textContent = message;
      }
    }, 100);
  }
  
  // Listen for extraction command - this stays active
  chrome.runtime.onMessage.addListener(handleContentMessage);
  
  function handleContentMessage(message, sender) {
    if (
      !message ||
      typeof message !== 'object' ||
      !(sender == null || !chrome?.runtime?.id || sender.id === chrome.runtime.id)
    ) {
      return;
    }

    if (message.type === 'START_EXTRACTION') {
      // Check if extraction is already running
      if (extractionInProgress) {
        console.debug('Extraction already in progress');
        const busyPayload = {
          type: 'EXTRACTION_ERROR',
          error: {
            code: 'ALREADY_RUNNING',
            message: 'Extraction already in progress'
          }
        };
        if (message.requestId !== undefined) {
          busyPayload.requestId = message.requestId;
        }
        void sendRuntimeMessage(busyPayload);
        return;
      }
      const mode = message.mode || 'markdown';
      void performExtraction(mode, message.snapshot, message.requestId, message.expectedVideoId);
    }
  }
  
  async function performExtraction(mode, snapshot, requestId, expectedVideoId) {
    extractionInProgress = true;
    currentSnapshot = acceptSnapshot(snapshot);
    cachedPlayerResponse = null;
    cachedYouTubeConfig = null;
    cachedInitialData = null;
    cachedInlineScriptTexts = null;

    const extractionMode = mode === 'clipboard' ? 'clipboard' : 'markdown';
    let port = null;
    let heartbeat = null;

    try {
      announceToScreenReader('Starting transcript extraction', 'polite');

      port = chrome.runtime.connect({ name: 'yt-transcript' });
      const ping = () => { try { port.postMessage({ type: 'ping' }); } catch {} };
      ping();
      heartbeat = setInterval(ping, 20000);

      const videoId = extractVideoId();
      if (expectedVideoId != null && videoId !== expectedVideoId) {
        throw new ExtensionError('Video changed before extraction', 'VIDEO_CHANGED');
      }
      if (!videoId) {
        throw new ExtensionError('No video found on this page', 'NO_VIDEO');
      }

      announceToScreenReader('Video found, extracting transcript', 'polite');

      const metadata = await extractMetadata();

      const transcript = await extractTranscript(videoId);
      const currentVideoId = extractVideoId();
      if (currentVideoId !== videoId) {
        throw new ExtensionError('Video changed during extraction', 'VIDEO_CHANGED');
      }
      if (!transcript) {
        const error = new ExtensionError('No transcript available for this video', 'NO_TRANSCRIPT');
        const tracks = cachedPlayerResponse?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
        error.noCaptions = Array.isArray(tracks) && tracks.length === 0 &&
          !currentSnapshot?.transcriptParams && !findTranscriptParams(cachedPlayerResponse) &&
          !findTranscriptParams(await getInitialData());
        throw error;
      }

      const output = formatOutput({
        ...metadata,
        transcript,
        videoId
      });

      let result;
      if (extractionMode === 'clipboard') {
        result = await copyToClipboard(output);
      } else {
        result = await downloadAsMarkdown(output, metadata.title || 'transcript');
      }

      if (!result.success) {
        throw new ExtensionError(result.error || 'Output failed', 'OUTPUT_FAILED');
      }

      const successMessage = extractionMode === 'clipboard'
        ? 'Transcript copied to clipboard'
        : 'Transcript downloaded as Markdown';
      announceToScreenReader(successMessage, 'assertive');

      const successData = { mode: extractionMode, videoId };
      if (result.filename) {
        successData.filename = result.filename;
      }

      const successPayload = {
        type: 'EXTRACTION_SUCCESS',
        data: successData
      };
      if (requestId !== undefined) {
        successPayload.requestId = requestId;
      }
      await sendRuntimeMessage(successPayload);

    } catch (error) {
      console.error('Extraction failed:', error);
      
      // Special handling for timeout errors
      let errorCode = error.code || 'EXTRACTION_FAILED';
      let errorMessage = error.message || 'Extraction failed';
      
      if (error.code === 'NETWORK_TIMEOUT') {
        errorMessage = 'Request timed out. Please check your connection and try again.';
      }
      
      // Announce error to screen readers
      announceToScreenReader(`Error: ${errorMessage}`, 'assertive');
      
      const errorPayload = {
        type: 'EXTRACTION_ERROR',
        error: {
          code: errorCode,
          message: errorMessage,
          mode: extractionMode
        }
      };
      if (error.noCaptions) errorPayload.error.noCaptions = true;
      if (requestId !== undefined) {
        errorPayload.requestId = requestId;
      }
      await sendRuntimeMessage(errorPayload);
    } finally {
      if (heartbeat !== null) {
        clearInterval(heartbeat);
      }
      if (port) {
        try { port.disconnect(); } catch {}
      }
      cachedPlayerResponse = null;
      cachedYouTubeConfig = null;
      cachedInitialData = null;
      cachedInlineScriptTexts = null;
      currentSnapshot = null;
      // Reset the in-progress flag
      extractionInProgress = false;
    }
  }
  
  function extractVideoId(url) {
    return extractVideoIdFromUrl(url || window.location.href, window.location.origin);
  }

  function acceptSnapshot(snapshot) {
    return normalizeVideoId(snapshot?.videoId) === extractVideoId() && snapshot?.videoId ? snapshot : null;
  }

  async function extractMetadata() {
    const metadata = {
      title: null,
      channelName: null,
      publishDate: null,
      description: null,
      channelUrl: null
    };
    
    try {
      const playerResponse = await getPlayerResponse();
      
      // Required: title
      metadata.title = playerResponse?.videoDetails?.title;
      if (!metadata.title) {
        metadata.title = document.title?.replace(/^\(\d+\+?\)\s*/, '').replace(/ - YouTube$/, '').trim() ||
          document.querySelector('h1.ytd-watch-metadata yt-formatted-string, h2.ytd-reel-player-header-renderer')?.textContent?.trim();
      }
      
      if (!metadata.title) {
        throw new ExtensionError('Video title not found', 'NO_TITLE');
      }
      
      // Optional: channel name
      metadata.channelName = playerResponse?.videoDetails?.author ||
                            playerResponse?.microformat?.playerMicroformatRenderer?.ownerChannelName ||
                            document.querySelector('#channel-name yt-formatted-string')?.textContent?.trim() ||
                            document.querySelector('.ytd-reel-player-header-renderer .ytd-channel-name')?.textContent?.trim();
      
      // Optional: publish date
      const publishDate = playerResponse?.videoDetails?.publishDate ||
                         playerResponse?.microformat?.playerMicroformatRenderer?.publishDate ||
                         playerResponse?.microformat?.playerMicroformatRenderer?.uploadDate;

      if (publishDate) {
        const formatted = formatPublishDate(publishDate);
        if (formatted) {
          metadata.publishDate = formatted;
        }
      }
      
      // Optional: description
      const desc = playerResponse?.videoDetails?.shortDescription;
      if (desc && desc.trim()) {
        metadata.description = desc.trim();
      }
      
      // Optional: channel URL
      const channelId = playerResponse?.videoDetails?.channelId ||
                       playerResponse?.microformat?.playerMicroformatRenderer?.externalChannelId;
      if (typeof channelId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(channelId)) {
        metadata.channelUrl = `https://www.youtube.com/channel/${channelId}`;
      }
      
    } catch (error) {
      // Re-throw if title extraction failed (required)
      if (error.code === 'NO_TITLE') {
        throw error;
      }
      // Otherwise continue with partial metadata
      console.warn('Metadata extraction partially failed:', error);
    }
    
    return metadata;
  }
  
  function isExpectedExtractionMiss(error) {
    const message = typeof error?.message === 'string' ? error.message : '';
    return message.includes('429') ||
      /^(No caption tracks found|No valid caption track URL|Unsupported caption URL|Caption fetch failed|Caption response was empty|Caption response was not valid JSON|Invalid JSON3 caption data|Transcript data empty|Could not extract Innertube config|No transcript params found|Innertube request failed|No text extracted from Innertube segments|TimedText fetch failed|No captions in TimedText response|Failed to parse XML transcript|No text nodes in XML|No transcript button available for this video|Transcript panel is unavailable|No transcript rows available for this video|Element )/.test(message);
  }

  async function extractTranscript(videoId) {
    const methods = [
      extractFromDOM,
      extractFromCaptionTracks,
      extractFromInnertube,
      extractFromTimedText,
      extractFromVisibleText
    ];

    let networkTimeout = null;
    let rateLimit = null;
    let truncatedDomTranscript = null;
    for (const method of methods) {
      if (videoId && extractVideoId() !== videoId) {
        throw new ExtensionError('Video changed during extraction', 'VIDEO_CHANGED');
      }
      if (method === extractFromTimedText && rateLimit) continue;
      if (method === extractFromVisibleText && truncatedDomTranscript) {
        console.debug('Falling back to truncated DOM transcript');
        return truncatedDomTranscript;
      }
      try {
        const result = await method(videoId);
        if (videoId && extractVideoId() !== videoId) {
          throw new ExtensionError('Video changed during extraction', 'VIDEO_CHANGED');
        }
        if (result?.transcript) {
          if (method === extractFromDOM && result.truncated) {
            truncatedDomTranscript = result.transcript;
            continue;
          }
          console.debug(`Transcript extracted using ${method.name}`);
          return result.transcript;
        }
      } catch (error) {
        if (error?.code === 'VIDEO_CHANGED') {
          throw error;
        }
        if (videoId && extractVideoId() !== videoId) {
          throw new ExtensionError('Video changed during extraction', 'VIDEO_CHANGED');
        }
        // A later method can still succeed after a network timeout.
        if (error?.code === 'NETWORK_TIMEOUT') networkTimeout = error;
        if (error?.code === 'RATE_LIMITED') rateLimit = error;
        if (!isExpectedExtractionMiss(error)) {
          const message = typeof error?.message === 'string' ? error.message : 'Unknown extraction error';
          console.warn(`Method ${method.name} failed:`, message);
        }
      }
    }

    if (truncatedDomTranscript) {
      return truncatedDomTranscript;
    }
    if (rateLimit) throw rateLimit;
    if (networkTimeout) throw networkTimeout;
    return null;
  }
  
  async function extractFromCaptionTracks() {
      const playerResponse = await getPlayerResponse();
      const rawTracks = playerResponse?.captions?.playerCaptionsTracklistRenderer?.captionTracks;

      if (!Array.isArray(rawTracks) || rawTracks.length === 0) {
        throw new Error('No caption tracks found');
      }

      const preferredLang = document.documentElement?.lang || navigator.language || 'en';
      const rankedTracks = rankCaptionTracks(rawTracks, preferredLang);
      if (rankedTracks.length === 0) {
        throw new Error('No valid caption track URL');
      }

      const candidates = rankedTracks.slice(0, 3);
      let lastError = null;

      for (const track of candidates) {
        try {
          // Construct JSON3 format URL
          const url = new URL(track.baseUrl);
          if (!isAllowedCaptionUrl(url.toString())) {
            lastError = new Error('Unsupported caption URL');
            continue;
          }
          url.searchParams.set('fmt', 'json3');

          // Fetch caption data
          const response = await fetchWithTimeout(url.toString(), {
            credentials: 'include',
            headers: {
              'Accept': 'application/json'
            }
          }, NETWORK_TIMEOUT_MS);

          if (!response.ok) {
            if (response.status === 429) {
              throw new ExtensionError('YouTube rate limit reached (HTTP 429). Try again later.', 'RATE_LIMITED');
            }
            lastError = new Error(`Caption fetch failed: ${response.status}`);
            continue;
          }

          const rawText = await response.text();
          if (!rawText.trim()) {
            lastError = new Error('Caption response was empty');
            continue;
          }

          let data;
          try {
            data = JSON.parse(rawText);
          } catch {
            lastError = new Error('Caption response was not valid JSON');
            continue;
          }

          // Extract and flatten transcript text
          const transcript = extractTextFromJson3(data);

          return {
            transcript,
            language: track.languageCode,
            source: 'captionTracks'
          };
        } catch (error) {
          if (error?.code === 'NETWORK_TIMEOUT' || error?.code === 'RATE_LIMITED') {
            throw error;
          }
          lastError = error;
        }
      }

      throw lastError || new Error('No valid caption track URL');
  }
  
  function youtubeApiOrigin() {
    const { origin } = window.location;
    return urlHelpers.YOUTUBE_HOSTS.some(host => origin === 'https://' + host)
      ? origin : 'https://www.youtube.com';
  }

  async function extractFromInnertube() {
      const config = await getYouTubeConfig();
      
      if (!config || !config.apiKey || !config.context) {
        throw new Error('Could not extract Innertube config');
      }
      
      let transcriptParams = currentSnapshot?.transcriptParams || findTranscriptParams(await getInitialData());
      
      if (!transcriptParams) {
        // Older page shapes can keep transcript params in player response panels.
        const playerResponse = await getPlayerResponse();
        transcriptParams = findTranscriptParams(playerResponse);
      }

      if (!transcriptParams) {
        throw new Error('No transcript params found');
      }
      
      // Build request
      const requestBody = {
        context: config.context,
        params: transcriptParams
      };
      
      // Make API request
      const response = await fetchWithTimeout(
        `${youtubeApiOrigin()}/youtubei/v1/get_transcript?key=${encodeURIComponent(config.apiKey)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(requestBody),
          credentials: 'include'
        },
        NETWORK_TIMEOUT_MS
      );
      
      if (!response.ok) {
        throw new Error(`Innertube request failed: ${response.status}`);
      }
      
      const data = await response.json();
      
      // Extract transcript segments
      const transcript = extractTextFromInnertube(data);
      
      return {
        transcript,
        source: 'innertube'
      };
  }

  async function extractFromTimedText(videoId) {
      const lang = document.documentElement.lang?.split('-')[0] || 'en';
      
      const url = `${youtubeApiOrigin()}/api/timedtext?lang=${encodeURIComponent(lang)}&v=${encodeURIComponent(videoId)}`;
      
      const response = await fetchWithTimeout(url, {
        credentials: 'include'
      }, NETWORK_TIMEOUT_MS);
      
      if (!response.ok) {
        throw new Error(`TimedText fetch failed: ${response.status}`);
      }
      
      const xmlText = await response.text();
      
      if (!xmlText || !xmlText.includes('<text')) {
        throw new Error('No captions in TimedText response');
      }
      
      const transcript = extractTextFromXML(xmlText);
      
      return {
        transcript,
        language: lang,
        source: 'timedtext'
      };
  }
  
  function extractTextFromXML(xmlText) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, 'text/xml');

    if (doc.querySelector?.('parsererror') || doc.getElementsByTagName?.('parsererror')?.length) {
      throw new Error('Failed to parse XML transcript');
    }

    const textNodes = doc.querySelectorAll('text');
    if (textNodes.length === 0) {
      throw new Error('No text nodes in XML');
    }

    const lines = Array.from(textNodes)
      .map(node => node.textContent ? decodeXmlEntities(node.textContent).replace(/\s+/g, ' ').trim() : '')
      .filter(text => text.length > 0);

    if (lines.length === 0) {
      throw new Error('No text nodes in XML');
    }

    return lines.join('\n').trim();
  }

  const WAIT_TRANSCRIPT_SEGMENT_SELECTOR =
    'ytd-engagement-panel-section-list-renderer ytd-transcript-segment-renderer, ytd-engagement-panel-section-list-renderer transcript-segment-view-model';

  function transcriptDomSelectors() {
    return {
      panels: [
        'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-searchable-transcript"]',
        'ytd-engagement-panel-section-list-renderer[target-id="PAmodern_transcript_view"]',
        'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-transcript"]',
        'ytd-engagement-panel-section-list-renderer:has(transcript-segment-view-model)',
        'ytd-engagement-panel-section-list-renderer:has(ytd-transcript-segment-renderer)'
      ],
      segments: ['ytd-transcript-segment-renderer', 'transcript-segment-view-model'],
      text: '.segment-text, .ytwTranscriptSegmentViewModelSegment, span.ytAttributedStringHost'
    };
  }

  function queryCandidates(selector) {
    if (typeof document.querySelectorAll !== 'function') {
      return [document.querySelector(selector)].filter(Boolean);
    }
    return document.querySelectorAll(selector);
  }

  async function extractFromDOM(videoId) {
    const selectors = transcriptDomSelectors();
    const segmentSelector = selectors.segments.join(', ');
    const isHiddenPanel = candidate =>
      candidate?.getAttribute?.('visibility') === 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN';
    const isExpandedPanel = candidate =>
      candidate?.getAttribute?.('visibility') === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';
    const hasSegments = candidate => Boolean(candidate?.querySelector?.(segmentSelector));

    const findPanel = () => {
      const seen = new Set();
      const visiblePanels = [];
      for (const selector of selectors.panels) {
        for (const candidate of queryCandidates(selector)) {
          if (!candidate || seen.has(candidate) || typeof candidate.querySelectorAll !== 'function' || isHiddenPanel(candidate)) {
            continue;
          }
          seen.add(candidate);
          visiblePanels.push(candidate);
        }
      }

      return visiblePanels.find(candidate => isExpandedPanel(candidate) && hasSegments(candidate)) ||
        visiblePanels.find(candidate => hasSegments(candidate)) ||
        visiblePanels.find(candidate => isExpandedPanel(candidate)) ||
        visiblePanels[0] ||
        null;
    };

    let openedPanel = false;
    let expandedDescription = false;
    let panel = findPanel();
    let segments = panel?.querySelectorAll(segmentSelector);
    try {
      if (!segments?.length) {
        let trigger = findTranscriptTrigger();
        if (!trigger) {
          const expand = document.querySelector('#description-inline-expander #expand');
          if (expand?.getClientRects?.().length) {
            triggerClick(expand);
            expandedDescription = true;
            trigger = await waitForElement('transcript trigger', 200, findTranscriptTrigger, document.body);
          }
        }
        if (!trigger) throw new Error('No transcript button available for this video');
        triggerClick(trigger);
        openedPanel = true;
        // Wait for rows inside a non-hidden engagement panel.
        await waitForElement(WAIT_TRANSCRIPT_SEGMENT_SELECTOR, 5000);
        panel = findPanel();
      }
      if (!panel) throw new Error('Transcript panel is unavailable');

      const MAX_ROWS = 10000;
      const MAX_SCROLL_STEPS = 200;
      const MAX_SCROLL_DURATION_MS = 15000;
      const SCROLL_SETTLE_MS = 75;
      const rows = new Map();
      let unchanged = 0;
      let scrollSteps = 0;
      let truncated = false;
      const scrollStartedAt = Date.now();

      const collectCurrentRows = () => {
        segments = panel.querySelectorAll(segmentSelector);
        const passCounts = new Map();
        for (let index = 0; index < segments.length; index++) {
          if (rows.size >= MAX_ROWS) {
            truncated = true;
            break;
          }
          const segment = segments[index];
          const textNode = segment.querySelector(selectors.text);
          const rawText = textNode ? (textNode.textContent || '') : (segment.textContent || '');
          const text = cleanTranscriptLine(rawText);
          if (!text) continue;
          const timestamp = segment.querySelector('.segment-timestamp, .ytwTranscriptSegmentViewModelTimestamp')?.textContent?.trim() || '';
          const startMs = segment.getAttribute?.('data-start-ms');
          const baseKey = startMs ? `ms:${startMs}:${text}` : `${timestamp}:${text}`;
          const occurrence = (passCounts.get(baseKey) || 0) + 1;
          passCounts.set(baseKey, occurrence);
          const key = `${baseKey}#${occurrence}`;
          if (!rows.has(key)) {
            rows.set(key, text);
          }
        }
      };

      const isScrollableContainer = container =>
        Number.isFinite(container?.scrollHeight) &&
        Number.isFinite(container?.clientHeight) &&
        container.clientHeight > 0 &&
        container.scrollHeight > container.clientHeight;

      const firstSegment = panel.querySelector(segmentSelector);
      let scroller = firstSegment?.parentElement;
      while (scroller && scroller !== panel && !isScrollableContainer(scroller)) {
        scroller = scroller.parentElement;
      }
      if (!scroller || !panel.contains(scroller)) scroller = panel;
      const originalScroll = scroller.scrollTop;
      try {
        if (isScrollableContainer(scroller) && originalScroll > 0) {
          scroller.scrollTop = 0;
          await new Promise(resolve => setTimeout(resolve, SCROLL_SETTLE_MS));
        }
        collectCurrentRows();

        // A virtual list leaves space below its last mounted row.
        const reachesBottom = () => {
          const last = segments[segments.length - 1]?.getBoundingClientRect?.();
          const box = scroller.getBoundingClientRect?.();
          return last && box && last.bottom - box.top - (scroller.clientTop || 0) +
            scroller.scrollTop >= scroller.scrollHeight - 1;
        };
        if (!truncated && isScrollableContainer(scroller) && !reachesBottom()) {
          while (true) {
            const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
            if (scroller.scrollTop >= maxScrollTop) {
              break;
            }
            if (scrollSteps >= MAX_SCROLL_STEPS || (Date.now() - scrollStartedAt) >= MAX_SCROLL_DURATION_MS) {
              truncated = true;
              break;
            }

            const step = Math.max(1, Math.floor(scroller.clientHeight * 0.85));
            const beforeScrollTop = scroller.scrollTop;
            scroller.scrollTop = Math.min(maxScrollTop, beforeScrollTop + step);
            const advanced = scroller.scrollTop > beforeScrollTop;

            if (!advanced) {
              collectCurrentRows();
              truncated = true;
              break;
            }

            scrollSteps++;
            await new Promise(resolve => setTimeout(resolve, SCROLL_SETTLE_MS));

            const countBefore = rows.size;
            collectCurrentRows();
            if (rows.size >= MAX_ROWS) {
              if (scroller.scrollTop < Math.max(0, scroller.scrollHeight - scroller.clientHeight)) {
                truncated = true;
              }
              break;
            }

            unchanged = rows.size === countBefore ? unchanged + 1 : 0;
            if (unchanged >= 2) {
              truncated = scroller.scrollTop < scroller.scrollHeight - scroller.clientHeight;
              break;
            }
          }
        }
      } finally {
        if (scroller.scrollTop !== originalScroll) scroller.scrollTop = originalScroll;
      }

      if (truncated) {
        console.warn(`Transcript DOM scroll truncated at ${rows.size} rows after ${scrollSteps} steps`);
      }

      if (videoId && extractVideoId() !== videoId) {
        throw new ExtensionError('Video changed during extraction', 'VIDEO_CHANGED');
      }

      const lines = [...rows.values()];
      if (!lines.length) throw new Error('No transcript rows available for this video');
      return { transcript: lines.join('\n'), source: 'dom', truncated };
    } finally {
      if (openedPanel) closeOpenedTranscript(panel || findPanel());
      if (expandedDescription) {
        try {
          const collapse = document.querySelector('#description-inline-expander #collapse');
          if (collapse?.getClientRects?.().length) {
            triggerClick(collapse);
          }
        } catch {
          // Best-effort description collapse must not fail extraction.
        }
      }
    }
  }

  // Close only the panel this extraction opened. The modern panel labels its
  // control "Close"; the legacy one uses "Close transcript". Searching inside
  // the panel keeps a generic "Close" elsewhere on the page from matching.
  function closeOpenedTranscript(panel) {
    try {
      const candidates = panel?.querySelectorAll('button, [role="button"]') || [];
      for (const candidate of candidates) {
        const names = [candidate.getAttribute?.('aria-label'), candidate.getAttribute?.('title')];
        if (names.some(name => /^\s*close(\s+transcript)?\s*$/i.test(name || '')) && candidate.getClientRects?.().length) {
          triggerClick(candidate);
          return;
        }
      }
      const visibilityButton = panel?.querySelector?.('#visibility-button button');
      if (visibilityButton?.getClientRects?.().length) {
        triggerClick(visibilityButton);
      }
    } catch {
      // A missing close control must not fail an export that already has rows.
    }
  }

  async function extractFromVisibleText() {
    const lines = extractTranscriptFromVisibleText(document.body?.innerText || '');
    return lines.length ? { transcript: lines.join('\n'), source: 'visibleText' } : null;
  }

  function findVisibleElement(selector) {
    for (const match of queryCandidates(selector)) {
      const parentPanel = match.closest?.('ytd-engagement-panel-section-list-renderer');
      if (parentPanel?.getAttribute?.('visibility') !== 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN') {
        return match;
      }
    }
    return null;
  }

  async function waitForElement(selector, timeout = 5000, find = findVisibleElement, root) {
    const findVisibleMatch = () => find(selector);
    const initial = findVisibleMatch();
    if (initial) {
      return initial;
    }

    const observeRoot = root ||
      document.querySelector?.('#panels') ||
      document.querySelector?.('ytd-engagement-panel-section-list-renderer')?.parentElement ||
      document.body;

    if (!observeRoot) {
      throw new Error(`Element ${selector} not found (document body unavailable)`);
    }

    return new Promise((resolve, reject) => {
      let timeoutId = null;
      let coalesceId = null;
      let settled = false;

      const cleanup = () => {
        observer.disconnect();
        if (timeoutId !== null) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
        if (coalesceId !== null) {
          clearTimeout(coalesceId);
          coalesceId = null;
        }
      };

      const check = () => {
        coalesceId = null;
        if (settled) {
          return;
        }
        const element = findVisibleMatch();
        if (element) {
          settled = true;
          cleanup();
          resolve(element);
        }
      };

      const observer = new MutationObserver(() => {
        if (settled || coalesceId !== null) {
          return;
        }
        check();
        if (!settled) coalesceId = setTimeout(check, 50);
      });

      observer.observe(observeRoot, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: root ? ['hidden', 'class', 'style', 'aria-label', 'title'] : ['visibility']
      });

      timeoutId = setTimeout(() => {
        if (settled) {
          return;
        }
        const element = findVisibleMatch();
        settled = true;
        cleanup();
        if (element) {
          resolve(element);
        } else {
          reject(new Error(`Element ${selector} not found after ${timeout}ms`));
        }
      }, timeout);
    });
  }

  function isCloseOrDismissControl(element) {
    if (!element) {
      return false;
    }
    if (element.closest?.('#visibility-button')) {
      return true;
    }
    const labelText = [
      element.getAttribute?.('aria-label') || '',
      element.getAttribute?.('title') || '',
      element.textContent || ''
    ].join(' ');
    return /\b(close|dismiss|hide)\b/i.test(labelText);
  }

  function findTranscriptTrigger() {
    const directSelectors = [
      'button[aria-label*="transcript" i]',
      'button[title*="transcript" i]',
      'tp-yt-paper-item[aria-label*="transcript" i]'
    ];

    for (const selector of directSelectors) {
      for (const candidate of queryCandidates(selector)) {
        if (candidate && !isCloseOrDismissControl(candidate) && candidate.getClientRects?.().length) {
          return candidate;
        }
      }
    }

    const descriptionButton = document.querySelector('ytd-video-description-transcript-section-renderer button');
    if (descriptionButton && !isCloseOrDismissControl(descriptionButton) && descriptionButton.getClientRects?.().length) {
      return descriptionButton;
    }

    const menuItems = Array.from(document.querySelectorAll?.('button, ytd-menu-service-item-renderer') || []);
    for (const item of menuItems) {
      if (isCloseOrDismissControl(item)) {
        continue;
      }
      const text = `${item.getAttribute?.('aria-label') || ''} ${item.textContent || ''}`;
      if (/transcript/i.test(text) && item.getClientRects?.().length) {
        const actionable = item.querySelector?.('tp-yt-paper-item, button, a');
        const target = actionable || item;
        if (!isCloseOrDismissControl(target)) {
          return target;
        }
      }
    }

    return null;
  }

  function triggerClick(element) {
    if (!element) {
      return;
    }

    if (typeof element.click === 'function') {
      element.click();
      return;
    }

    element.dispatchEvent(new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      view: window
    }));
  }

  function tryParseJson(text) {
    if (typeof text !== 'string' || !text) {
      return null;
    }

    try {
      return JSON.parse(text);
    } catch (error) {
      console.warn('Failed to parse JSON block:', error);
      return null;
    }
  }
  
  function getInlineScriptTexts() {
    if (cachedInlineScriptTexts) {
      return cachedInlineScriptTexts;
    }

    const scripts = document.querySelectorAll?.('script') || [];
    const texts = [];
    for (const script of scripts) {
      if (script.src) {
        continue;
      }
      const text = script.textContent;
      if (text) {
        texts.push(text);
      }
    }

    cachedInlineScriptTexts = texts;
    return cachedInlineScriptTexts;
  }

  async function getPlayerResponse() {
    if (cachedPlayerResponse) {
      return cachedPlayerResponse;
    }

    if (currentSnapshot) {
      cachedPlayerResponse = { videoDetails: currentSnapshot, captions: { playerCaptionsTracklistRenderer: { captionTracks: currentSnapshot.captionTracks } } };
      return cachedPlayerResponse;
    }

    for (const text of getInlineScriptTexts()) {
      if (text.includes('ytInitialPlayerResponse')) {
        const jsonText = extractJsonBlock(text, 'ytInitialPlayerResponse');
        const parsed = tryParseJson(jsonText);
        if (normalizeVideoId(parsed?.videoDetails?.videoId) === extractVideoId()) {
          cachedPlayerResponse = parsed;
          return cachedPlayerResponse;
        }
      }

      if (text.includes('"playerResponse"')) {
        const jsonText = extractJsonBlock(text, '"playerResponse"');
        const parsed = tryParseJson(jsonText);
        if (normalizeVideoId(parsed?.videoDetails?.videoId) === extractVideoId()) {
          cachedPlayerResponse = parsed;
          return cachedPlayerResponse;
        }
      }
    }

    console.debug('No playerResponse found in page data');
    return null;
  }

  async function getInitialData() {
    if (cachedInitialData) {
      return cachedInitialData;
    }

    const expectedVideoId = extractVideoId();

    for (const text of getInlineScriptTexts()) {
      if (!text.includes('ytInitialData')) {
        continue;
      }

      const jsonText = extractJsonBlock(text, 'ytInitialData');
      const parsed = tryParseJson(jsonText);
      if (!parsed) {
        continue;
      }

      const dataVideoId = getInitialDataVideoId(parsed);
      if (dataVideoId && dataVideoId !== expectedVideoId) {
        continue;
      }

      cachedInitialData = parsed;
      return cachedInitialData;
    }

    console.debug('No ytInitialData found in page data');
    return null;
  }
  
  async function getYouTubeConfig() {
    if (cachedYouTubeConfig) {
      return cachedYouTubeConfig;
    }

    for (const text of getInlineScriptTexts()) {
      if (!text.includes('INNERTUBE_API_KEY')) {
        continue;
      }

      const apiKeyMatch = text.match(/"INNERTUBE_API_KEY"\s*:\s*"([^"\\]+)"/);
      if (!apiKeyMatch) {
        continue;
      }

      const contextJson = extractJsonBlock(text, '"INNERTUBE_CONTEXT"');
      const context = tryParseJson(contextJson);
      if (!context) {
        continue;
      }

      cachedYouTubeConfig = {
        apiKey: apiKeyMatch[1],
        context
      };

      return cachedYouTubeConfig;
    }

    console.debug('No YouTube config found in script tags');
    return null;
  }
    
  async function copyToClipboard(text) {
    // Prefer async clipboard API when available
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return { success: true };
      } catch (error) {
        console.warn('navigator.clipboard write failed, falling back:', error);
      }
    }

    // Fallback to execCommand-based copy
    let textarea = null;
    const previousActiveElement = document.activeElement;
    const selection = document.getSelection?.();
    const previousRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;

    try {
      textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.top = '0';
      textarea.style.left = '0';
      textarea.style.opacity = '0';
      textarea.style.pointerEvents = 'none';
      document.body.appendChild(textarea);

      textarea.focus?.({ preventScroll: true });
      textarea.select?.();
      const successful = document.execCommand('copy');

      if (!successful) {
        throw new Error('Fallback clipboard copy failed');
      }

      return { success: true };
    } catch (error) {
      console.error('Clipboard copy failed:', error);
      return { success: false, error: error?.message || 'Clipboard copy failed' };
    } finally {
      if (textarea) {
        if (typeof textarea.remove === 'function') {
          textarea.remove();
        } else if (textarea.parentNode?.removeChild) {
          textarea.parentNode.removeChild(textarea);
        }
      }

      if (selection) {
        try {
          selection.removeAllRanges();
          if (previousRange) {
            selection.addRange(previousRange);
          }
        } catch {
          // Ignore selection restoration errors.
        }
      }

      if (previousActiveElement && typeof previousActiveElement.focus === 'function') {
        try {
          previousActiveElement.focus({ preventScroll: true });
        } catch {
          // Ignore focus restoration errors if element is detached.
        }
      }
    }
  }

  function downloadAsMarkdown(text, title) {
    let url = null;
    let anchor = null;
    let revokeScheduled = false;

    try {
      // Create human-readable timestamp for filename
      const now = new Date();
      const timestamp = now.toISOString().slice(0, 19).replace(/[T:]/g, '-');
      const filename = `YouTube-${sanitizeFilename(title)}-${timestamp}.md`;
      const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
      url = URL.createObjectURL(blob);

      anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();

      anchor.remove();
      anchor = null;

      setTimeout(() => {
        URL.revokeObjectURL(url);
      }, 15000);
      revokeScheduled = true;

      return { success: true, filename };
    } catch (error) {
      if (anchor) {
        try {
          anchor.remove();
        } catch {
          // Ignore cleanup errors.
        }
      }
      if (url && !revokeScheduled) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore cleanup errors.
        }
      }
      console.error('Download failed:', error);
      return { success: false, error: error?.message || 'Download failed' };
    }
  }
})();
