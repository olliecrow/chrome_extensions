(function(globalScope) {
  'use strict';

  if (globalScope.YTTranscriptUrl) {
    if (typeof module !== 'undefined' && module.exports) {
      module.exports = globalScope.YTTranscriptUrl;
    }
    return;
  }

  const YOUTUBE_HOSTS = Object.freeze([
    'youtube.com',
    'www.youtube.com',
    'm.youtube.com'
  ]);

  function normalizeVideoId(value) {
    if (typeof value !== 'string') {
      return null;
    }

    return /^[A-Za-z0-9_-]{11}$/.test(value) ? value : null;
  }

  function extractVideoId(url, origin) {
    if (typeof url !== 'string' || !url) {
      return null;
    }

    try {
      const parsedUrl = origin ? new URL(url, origin) : new URL(url);
      if (
        parsedUrl.protocol !== 'https:' ||
        parsedUrl.username ||
        parsedUrl.password ||
        parsedUrl.port ||
        parsedUrl.pathname.includes('//')
      ) {
        return null;
      }

      const hostname = parsedUrl.hostname;
      const pathParts = parsedUrl.pathname.split('/').filter(Boolean);

      if (hostname === 'youtu.be') {
        return pathParts.length === 1 ? normalizeVideoId(pathParts[0]) : null;
      }

      if (!YOUTUBE_HOSTS.includes(hostname)) {
        return null;
      }

      if (parsedUrl.pathname === '/watch') {
        return normalizeVideoId(parsedUrl.searchParams.get('v'));
      }

      if (
        pathParts.length === 2 &&
        (pathParts[0] === 'shorts' || pathParts[0] === 'embed' || pathParts[0] === 'live')
      ) {
        return normalizeVideoId(pathParts[1]);
      }
    } catch {
      return null;
    }

    return null;
  }

  function isSupportedYouTubeVideoUrl(tabUrl) {
    return extractVideoId(tabUrl) !== null;
  }

  function isAllowedCaptionUrl(value) {
    if (typeof value !== 'string' || !value) {
      return false;
    }

    try {
      const url = new URL(value);
      return (
        url.protocol === 'https:' &&
        !url.username &&
        !url.password &&
        !url.port &&
        YOUTUBE_HOSTS.includes(url.hostname) &&
        url.pathname === '/api/timedtext'
      );
    } catch {
      return false;
    }
  }

  function scoreBatchTab(tab) {
    if (!tab.discarded && tab.status === 'complete') {
      return tab.active ? 2 : 1;
    }
    return 0;
  }

  function planBatchTabs(tabs) {
    if (!Array.isArray(tabs)) {
      return { targets: [], duplicateCount: 0 };
    }

    const targets = [];
    const byVideoId = new Map();
    let duplicateCount = 0;

    for (const tab of tabs) {
      if (!tab || typeof tab !== 'object') {
        continue;
      }

      const videoId = extractVideoId(tab.url);
      if (!videoId) {
        continue;
      }

      const score = scoreBatchTab(tab);
      const existing = byVideoId.get(videoId);
      if (!existing) {
        byVideoId.set(videoId, { index: targets.length, score });
        targets.push(tab);
      } else {
        duplicateCount++;
        if (score > existing.score) {
          targets[existing.index] = tab;
          existing.score = score;
        }
      }
    }

    return { targets, duplicateCount };
  }

  const api = Object.freeze({
    YOUTUBE_HOSTS,
    normalizeVideoId,
    extractVideoId,
    isSupportedYouTubeVideoUrl,
    isAllowedCaptionUrl,
    planBatchTabs
  });

  globalScope.YTTranscriptUrl = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
