(function(globalScope) {
  'use strict';

  if (globalScope.YTTranscriptParser) {
    if (typeof module !== 'undefined' && module.exports) {
      module.exports = globalScope.YTTranscriptParser;
    }
    return;
  }

  const MAX_WALK_OBJECTS = 50000;

  function getIsAllowedCaptionUrl() {
    if (typeof globalScope.YTTranscriptUrl?.isAllowedCaptionUrl === 'function') {
      return globalScope.YTTranscriptUrl.isAllowedCaptionUrl;
    }
    if (typeof require === 'function') {
      try {
        const urlModule = require('./youtube-url.js');
        if (typeof urlModule?.isAllowedCaptionUrl === 'function') {
          return urlModule.isAllowedCaptionUrl;
        }
      } catch {
        // Ignore if require cannot resolve in non-Node contexts.
      }
    }
    return () => false;
  }

  function rankCaptionTracks(tracks, preferredLang) {
    if (!Array.isArray(tracks) || tracks.length === 0) {
      return [];
    }

    const isAllowed = getIsAllowedCaptionUrl();
    const targetLang = typeof preferredLang === 'string' && preferredLang.trim()
      ? preferredLang.trim().toLowerCase().split(/[-_]/)[0]
      : '';

    const preferredManual = [];
    const preferredAsr = [];
    const otherManual = [];
    const remaining = [];

    for (const track of tracks) {
      if (!track || !isAllowed(track.baseUrl)) {
        continue;
      }

      const trackLang = typeof track.languageCode === 'string' && track.languageCode.trim()
        ? track.languageCode.trim().toLowerCase().split(/[-_]/)[0]
        : '';
      const matchesLang = Boolean(targetLang) && trackLang === targetLang;
      const isAsr = track.kind === 'asr';

      if (matchesLang && !isAsr) {
        preferredManual.push(track);
      } else if (matchesLang && isAsr) {
        preferredAsr.push(track);
      } else if (!isAsr) {
        otherManual.push(track);
      } else {
        remaining.push(track);
      }
    }

    return [...preferredManual, ...preferredAsr, ...otherManual, ...remaining];
  }

  function extractJsonBlock(source, marker, maxBytes = 10_000_000) {
    if (typeof source !== 'string' || !source || typeof marker !== 'string' || !marker) {
      return null;
    }
    if (typeof maxBytes !== 'number' || maxBytes <= 0) {
      return null;
    }

    let searchFrom = 0;
    while (searchFrom < source.length) {
      const markerIndex = source.indexOf(marker, searchFrom);
      if (markerIndex === -1) {
        return null;
      }

      let cursor = markerIndex + marker.length;
      searchFrom = cursor;

      while (cursor < source.length && /\s/.test(source[cursor])) {
        cursor++;
      }

      const sep = source[cursor];
      if (sep !== '=' && sep !== ':') {
        continue;
      }
      cursor++;

      while (cursor < source.length && /\s/.test(source[cursor])) {
        cursor++;
      }

      if (source[cursor] !== '{') {
        continue;
      }

      const startIndex = cursor;
      const maxEnd = Math.min(source.length, startIndex + maxBytes);
      let depth = 0;
      let inString = false;
      let escaped = false;

      for (let i = startIndex; i < maxEnd; i++) {
        const char = source[i];

        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (char === '\\') {
            escaped = true;
          } else if (char === '"') {
            inString = false;
          }
          continue;
        }

        if (char === '"') {
          inString = true;
          continue;
        }

        if (char === '{') {
          depth++;
        } else if (char === '}') {
          depth--;
          if (depth === 0) {
            return source.slice(startIndex, i + 1);
          }
        }
      }

      return null;
    }

    return null;
  }

  function findTranscriptParams(source) {
    if (!source || typeof source !== 'object') {
      return null;
    }

    const seen = new Set();
    const queue = [source];
    let visited = 0;

    for (let head = 0; head < queue.length && visited < MAX_WALK_OBJECTS; head++) {
      const current = queue[head];
      if (!current || typeof current !== 'object' || seen.has(current)) {
        continue;
      }
      seen.add(current);
      visited++;

      const directParams = current.getTranscriptEndpoint?.params ||
        current.videoDescriptionTranscriptSectionRenderer?.openTranscriptCommand?.serializedShareEntity;

      if (typeof directParams === 'string' && directParams) {
        return directParams;
      }

      const values = Object.values(current);
      for (let i = 0; i < values.length; i++) {
        const child = values[i];
        if (child && typeof child === 'object' && !seen.has(child)) {
          queue.push(child);
        }
      }
    }

    return null;
  }

  function collectTranscriptLines(source, lines = []) {
    if (!source || typeof source !== 'object') {
      return lines;
    }

    const seen = new Set();
    const stack = [source];
    let visited = 0;

    while (stack.length > 0 && visited < MAX_WALK_OBJECTS) {
      const current = stack.pop();
      if (!current || typeof current !== 'object' || seen.has(current)) {
        continue;
      }
      seen.add(current);
      visited++;

      const segmentRenderer = current.transcriptSegmentRenderer ||
        current.transcriptSectionHeaderRenderer;

      const runs = segmentRenderer?.snippet?.runs;
      if (Array.isArray(runs)) {
        lines.push(runs.map(run => run?.text || '').join(''));
        seen.add(segmentRenderer);
      }

      const values = Object.values(current);
      for (let i = values.length - 1; i >= 0; i--) {
        const child = values[i];
        if (child && typeof child === 'object' && !seen.has(child)) {
          stack.push(child);
        }
      }
    }

    return lines;
  }

  function getInitialDataVideoId(data) {
    const videoId = data?.currentVideoEndpoint?.watchEndpoint?.videoId;
    return typeof videoId === 'string' && videoId ? videoId : null;
  }

  function extractTextFromJson3(data) {
    if (!data?.events || !Array.isArray(data.events)) {
      throw new Error('Invalid JSON3 caption data');
    }

    const lines = [];
    for (const event of data.events) {
      if (!Array.isArray(event.segs)) continue;
      const text = event.segs.map(seg => seg.utf8 || '').join('');
      if (!text) continue;
      const parts = text.split('\n');
      if (event.aAppend && lines.length) lines[lines.length - 1] += parts.shift();
      lines.push(...parts);
    }
    const normalized = lines.map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean);

    if (normalized.length === 0) {
      throw new Error('Transcript data empty');
    }

    return normalized.join('\n');
  }

  function extractTextFromInnertube(data) {
    const lines = collectTranscriptLines(data)
      .map(text => text ? text.replace(/\s+/g, ' ').trim() : '')
      .filter(text => text.length > 0);

    if (lines.length === 0) {
      throw new Error('No text extracted from Innertube segments');
    }

    return lines.join('\n').trim();
  }

  const XML_ENTITIES = Object.freeze({
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: '\''
  });

  function decodeXmlEntities(text) {
    if (typeof text !== 'string' || !text) {
      return '';
    }

    return text.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (match, entity) => {
      if (entity[0] === '#') {
        const codePoint = entity[1] === 'x' || entity[1] === 'X'
          ? parseInt(entity.slice(2), 16)
          : parseInt(entity.slice(1), 10);
        if (
          Number.isInteger(codePoint) &&
          codePoint >= 0 &&
          codePoint <= 0x10FFFF &&
          !(codePoint >= 0xD800 && codePoint <= 0xDFFF)
        ) {
          return String.fromCodePoint(codePoint);
        }
        return match;
      }
      return XML_ENTITIES[entity] ?? match;
    });
  }

  function cleanTranscriptLine(text) {
    if (typeof text !== 'string') {
      return '';
    }

    return text
      .replace(/[\u200B\uFEFF]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\d{1,2}:\d{2}(?::\d{2})?\s*/i, '')
      .replace(/^(?:(?:\d+\s+hours?,\s*)?(?:\d+\s+minutes?,\s*)?\d+\s+seconds?|(?:\d+\s+hours?,\s*)?\d+\s+minutes?|\d+\s+hours?)(?!s|\s|,|$)/i, '')
      .trim();
  }

  function extractTranscriptFromVisibleText(text) {
    if (typeof text !== 'string' || !text.includes('Transcript')) {
      return [];
    }

    const lines = text.split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean);

    const transcriptStart = lines.findIndex((line, index) => {
      const nextLine = lines[index + 1] || '';
      return line === 'Transcript' && nextLine.toLowerCase().includes('search transcript');
    });

    if (transcriptStart === -1) {
      return [];
    }

    const transcriptLines = [];
    for (const line of lines.slice(transcriptStart + 1)) {
      if (
        /^(All|Related|For you|Recently uploaded|People also watched|Explore more)$/i.test(line) ||
        (/^From /i.test(line) && !/[.?!]/.test(line) && line.length <= 80 && line.split(/\s+/).length <= 8)
      ) {
        break;
      }

      const cleaned = cleanTranscriptLine(line);
      if (cleaned && !/^search transcript$/i.test(cleaned) && !/^chapter \d+:/i.test(cleaned)) {
        transcriptLines.push(cleaned);
      }
    }

    return transcriptLines;
  }

  function formatPublishDate(dateString, now = new Date()) {
    if (!dateString || typeof dateString !== 'string') return null;

    try {
      const trimmed = dateString.trim();
      let date = null;
      // YYYY-MM-DD is a calendar day, not a UTC instant. Formatting it in a
      // zone west of UTC would otherwise show the previous day.
      let calendarDate = false;

      const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
      if (dateOnly) {
        const year = Number(dateOnly[1]);
        const month = Number(dateOnly[2]);
        const day = Number(dateOnly[3]);
        date = new Date(Date.UTC(year, month - 1, day));
        calendarDate = date.getUTCFullYear() === year &&
          date.getUTCMonth() === month - 1 &&
          date.getUTCDate() === day;
        if (!calendarDate) {
          console.warn('Invalid date format:', trimmed);
          return null;
        }
      } else if (trimmed.includes('-') || trimmed.includes('/')) {
        date = new Date(trimmed);
      } else if (/^\d+$/.test(trimmed)) {
        const timestamp = parseInt(trimmed, 10);
        if (timestamp > 1e12) {
          date = new Date(timestamp);
        } else if (timestamp > 1e9) {
          date = new Date(timestamp * 1000);
        }
      } else {
        date = new Date(trimmed);
      }

      if (!date || Number.isNaN(date.getTime())) {
        console.warn('Invalid date format:', trimmed);
        return null;
      }

      const earliest = Date.UTC(2005, 0, 1);
      if (date.getTime() < earliest || date.getTime() > now.getTime() + 2 * 86400000) {
        console.warn('Date out of reasonable range:', trimmed, '→', date.toISOString());
        return null;
      }

      const options = { year: 'numeric', month: 'long', day: 'numeric' };
      if (calendarDate) options.timeZone = 'UTC';
      return date.toLocaleDateString('en-US', options);
    } catch (error) {
      console.warn('Failed to format publish date:', dateString, error);
      return null;
    }
  }

  function formatOutput(data) {
    const lines = [];

    lines.push(data.title);

    if (data.channelName) {
      lines.push(data.channelName);
    }

    if (data.publishDate) {
      lines.push(data.publishDate);
    }

    if (data.description) {
      lines.push(data.description);
    }

    lines.push(`https://www.youtube.com/watch?v=${data.videoId}`);

    if (data.channelUrl) {
      lines.push(data.channelUrl);
    }

    lines.push('');
    lines.push(data.transcript);

    return lines.join('\n');
  }

  function sanitizeFilename(filename) {
    if (!filename || typeof filename !== 'string') {
      return 'youtube-transcript';
    }

    const stripped = filename
      .replace(/<[^>]*>/g, '')
      .replace(/[\x00-\x1F\x7F-\x9F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
      .replace(/[<>:"/\\|?*]/g, '-')
      .replace(/[-\s]+/g, '-')
      .replace(/^[.-]+|[.-]+$/g, '')
      .replace(/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?=\.|$)/i, '$1_');

    const title = Array.from(stripped).slice(0, 100).join('');

    // Leave room for the prefix, timestamp, .md and .crdownload. encodeInto
    // stops before the first code point that does not fit in the buffer.
    const { read } = new TextEncoder().encodeInto(title, new Uint8Array(180));
    return title.slice(0, read).toWellFormed().replace(/[.-]+$/, '') || 'youtube-transcript';
  }

  const api = Object.freeze({
    extractJsonBlock,
    findTranscriptParams,
    collectTranscriptLines,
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
  });

  globalScope.YTTranscriptParser = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
