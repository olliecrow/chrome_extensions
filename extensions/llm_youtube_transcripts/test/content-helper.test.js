const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const youtubeUrl = require('../lib/youtube-url.js');
const transcriptParser = require('../lib/transcript-parser.js');

const urlLibScript = fs.readFileSync(path.join(__dirname, '..', 'lib/youtube-url.js'), 'utf8');
const parserLibScript = fs.readFileSync(path.join(__dirname, '..', 'lib/transcript-parser.js'), 'utf8');
const contentScript = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8')
  .replace(/\n\}\)\(\);\s*$/, `
  window.__testHooks = {
    acceptSnapshot,
    announceToScreenReader,
    closeOpenedTranscript,
    copyToClipboard,
    downloadAsMarkdown,
    extractFromCaptionTracks,
    extractMetadata,
    extractTextFromXML,
    findTranscriptTrigger,
    getPlayerResponse,
    getInitialData,
    getYouTubeConfig,
    handleContentMessage,
    performExtraction,
    sendRuntimeMessage,
    transcriptDomSelectors,
    extractFromDOM,
    extractTranscript,
    extractVideoId,
    waitForElement,
    isExtractionInProgress: () => extractionInProgress,
    hasCachedState: () => Boolean(cachedPlayerResponse || cachedYouTubeConfig || cachedInitialData || cachedInlineScriptTexts || currentSnapshot)
  };
  window.__testHooks.resetExtractionCache = () => {
    cachedPlayerResponse = null;
    cachedYouTubeConfig = null;
    cachedInitialData = null;
    cachedInlineScriptTexts = null;
    currentSnapshot = null;
  };
})();`);

const context = {
  AbortController,
  TextEncoder,
  Blob,
  clearInterval,
  clearTimeout,
  chrome: {
    runtime: {
      connect() {
        return { postMessage() {}, disconnect() {} };
      },
      onMessage: { addListener() {} },
      sendMessage() {}
    }
  },
  console,
  document: {
    body: {
      appendChild() {}
    },
    createElement() {
      return { getAttribute() { return null; }, setAttribute() {}, style: {} };
    },
    querySelector() {
      return null;
    }
  },
  DOMParser: class {},
  MouseEvent: class {},
  MutationObserver: class {},
  navigator: {},
  setInterval,
  setTimeout,
  URL,
  window: {
    location: {
      href: 'https://www.youtube.com/watch?v=kxpbdFMgPJ4',
      origin: 'https://www.youtube.com',
      pathname: '/watch'
    }
  }
};

context.window.window = context.window;
context.window.document = context.document;

vm.createContext(context);
vm.runInContext(urlLibScript, context);
vm.runInContext(parserLibScript, context);
// Verify re-injection is idempotent.
vm.runInContext(urlLibScript, context);
vm.runInContext(parserLibScript, context);
vm.runInContext(contentScript, context);

test('extracts video ids from supported URL forms', () => {
  const cases = [
    ['https://www.youtube.com/watch?v=kxpbdFMgPJ4', 'kxpbdFMgPJ4'],
    ['https://youtube.com/watch?v=kxpbdFMgPJ4', 'kxpbdFMgPJ4'],
    ['https://m.youtube.com/watch?v=kxpbdFMgPJ4&feature=share', 'kxpbdFMgPJ4'],
    ['https://www.youtube.com/shorts/kxpbdFMgPJ4?feature=share', 'kxpbdFMgPJ4'],
    ['https://www.youtube.com/embed/kxpbdFMgPJ4', 'kxpbdFMgPJ4'],
    ['https://www.youtube.com/live/kxpbdFMgPJ4', 'kxpbdFMgPJ4'],
    ['https://youtu.be/kxpbdFMgPJ4?t=10', 'kxpbdFMgPJ4']
  ];

  for (const [url, expected] of cases) {
    assert.equal(youtubeUrl.extractVideoId(url, 'https://www.youtube.com'), expected, url);
    assert.equal(context.window.__testHooks.extractVideoId(url), expected, url);
  }
});

test('rejects missing or malformed video ids', () => {
  const cases = [
    'https://www.youtube.com/watch?v=not-a-video-id',
    'https://www.youtube.com/results?search_query=test',
    'http://www.youtube.com/watch?v=kxpbdFMgPJ4',
    'https://www.youtube.com/watch?v=%20kxpbdFMgPJ4%20',
    'https://www.m.youtube.com/watch?v=kxpbdFMgPJ4',
    'https://music.youtube.com/watch?v=kxpbdFMgPJ4',
    'https://youtu.be/',
    'https://youtu.be/not-a-video-id',
    'https://youtu.be/kxpbdFMgPJ4/extra',
    'https://www.youtube.com/shorts/kxpbdFMgPJ4/extra',
    'https://www.youtube.com/embed/kxpbdFMgPJ4/extra',
    'https://www.youtube.com/live/kxpbdFMgPJ4/extra',
    'https://www.youtube.com:8443/watch?v=kxpbdFMgPJ4',
    ['https://', 'user:pass', '@', 'www.youtube.com/watch?v=kxpbdFMgPJ4'].join(''),
    'https://www.youtube.com//shorts///kxpbdFMgPJ4/',
    'https://youtu.be//kxpbdFMgPJ4'
  ];

  for (const url of cases) {
    assert.equal(youtubeUrl.extractVideoId(url, 'https://www.youtube.com'), null, url);
    assert.equal(context.window.__testHooks.extractVideoId(url), null, url);
  }
});

test('keeps filenames usable on common file systems', () => {
  assert.equal(transcriptParser.sanitizeFilename(' A bad:/title?* '), 'A-bad-title');
  assert.equal(transcriptParser.sanitizeFilename('C++ <vector> vs <list>'), 'C++-vector-vs-list');
  assert.equal(transcriptParser.sanitizeFilename('CON'), 'CON_');
  assert.equal(transcriptParser.sanitizeFilename(''), 'youtube-transcript');
  assert.equal(transcriptParser.sanitizeFilename('---leading-and-trailing---'), 'leading-and-trailing');
  assert.equal(transcriptParser.sanitizeFilename('..hidden..'), 'hidden');
  assert.equal(transcriptParser.sanitizeFilename('a\x7Fb\x85c\u061Cd\u200Ee\u200Ff\u202Ag\u202Eh\u2066i\u2069j'), 'abcdefghij');
  assert.equal(transcriptParser.sanitizeFilename('\u202ENUL\x7F'), 'NUL_');
  const withSurrogate = `${'a'.repeat(99)}😀tail`;
  assert.equal(transcriptParser.sanitizeFilename(withSurrogate), `${'a'.repeat(99)}😀`);
  assert.equal(transcriptParser.sanitizeFilename(`${'a'.repeat(99)}.tail`), 'a'.repeat(99));
});

test('keeps download titles within character and UTF-8 byte limits', (t) => {
  t.mock.method(context.document, 'createElement', () => ({ style: {}, click() {}, remove() {} }));
  t.mock.method(context, 'setTimeout', callback => callback());

  for (const [input, expected] of [
    ['漢'.repeat(120), '漢'.repeat(60)],
    ['😀'.repeat(120), '😀'.repeat(45)],
    ['é'.repeat(120), 'é'.repeat(90)],
    ['漢'.repeat(59) + '😀tail', '漢'.repeat(59)],
    ['CON.' + 'a'.repeat(150), 'CON_.' + 'a'.repeat(95)],
    ['CON.' + '漢'.repeat(90), 'CON_.' + '漢'.repeat(58)]
  ]) {
    const title = transcriptParser.sanitizeFilename(input);
    assert.equal(title, expected);
    assert.ok(Array.from(title).length <= 100);
    assert.ok(Buffer.byteLength(title) <= 180);
    const result = context.window.__testHooks.downloadAsMarkdown('body', input);
    assert.equal(result.success, true);
    assert.ok(result.filename.startsWith(`YouTube-${expected}-`));
    const filename = `${result.filename}.crdownload`;
    assert.ok(Buffer.byteLength(filename) <= 222);
    assert.equal(Buffer.from(filename).toString('utf8'), filename);
  }
});

test('extracts JSON blocks that contain braces inside strings', () => {
  const source = 'var ytInitialPlayerResponse = {"title":"a } tricky title","nested":{"text":"brace { here"}}; next();';
  const json = transcriptParser.extractJsonBlock(source, 'ytInitialPlayerResponse');

  assert.deepEqual(JSON.parse(json), {
    title: 'a } tricky title',
    nested: { text: 'brace { here' }
  });
});

test('extractJsonBlock skips comments/conditionals, handles escaped backslashes, and enforces maxBytes', () => {
  const withComment = [
    '// ytInitialPlayerResponse mentions {ignored}',
    'if (window.ytInitialPlayerResponse) { doWork(); }',
    'var ytInitialPlayerResponse = {"path":"dir\\\\","quote":"a \\\\\\" } b","ok":true};'
  ].join('\n');
  const json = transcriptParser.extractJsonBlock(withComment, 'ytInitialPlayerResponse');
  assert.deepEqual(JSON.parse(json), {
    path: 'dir\\',
    quote: 'a \\" } b',
    ok: true
  });

  const payload = `var ytInitialData = {"text":"${'x'.repeat(50)}"};`;
  assert.equal(transcriptParser.extractJsonBlock(payload, 'ytInitialData', 20), null);
  assert.deepEqual(JSON.parse(transcriptParser.extractJsonBlock(payload, 'ytInitialData', 200)), {
    text: 'x'.repeat(50)
  });
});

test('tree walkers handle cyclic objects and 10,000-item arrays safely', () => {
  const cyclic = { name: 'root' };
  cyclic.self = cyclic;
  cyclic.items = Array.from({ length: 10000 }, (_, i) => ({ index: i }));
  cyclic.items.push({ getTranscriptEndpoint: { params: 'deep-token' } });
  assert.equal(transcriptParser.findTranscriptParams(cyclic), 'deep-token');

  const cyclicTranscript = {
    segments: Array.from({ length: 10000 }, (_, i) => ({
      transcriptSegmentRenderer: { snippet: { runs: [{ text: `line ${i}` }] } }
    }))
  };
  cyclicTranscript.self = cyclicTranscript;
  const collected = transcriptParser.collectTranscriptLines(cyclicTranscript);
  assert.equal(collected.length, 10000);
  assert.equal(collected[0], 'line 0');
  assert.equal(collected[9999], 'line 9999');
});

test('getInitialData skips stale SPA script blocks and accepts mocks lacking currentVideoEndpoint', async () => {
  const stale = {
    currentVideoEndpoint: { watchEndpoint: { videoId: 'dQw4w9WgXcQ' } },
    getTranscriptEndpoint: { params: 'stale-params' }
  };
  const current = {
    currentVideoEndpoint: { watchEndpoint: { videoId: 'kxpbdFMgPJ4' } },
    getTranscriptEndpoint: { params: 'current-params' }
  };
  let queryCount = 0;
  const scripts = [
    { src: 'https://www.youtube.com/s/desktop.js', textContent: `var ytInitialData = ${JSON.stringify(current)};` },
    { textContent: `var ytInitialData = ${JSON.stringify(stale)};` },
    { textContent: `var ytInitialData = ${JSON.stringify(current)};` }
  ];

  await withPage({
    querySelectorAll: selector => {
      if (selector === 'script') {
        queryCount++;
        return scripts;
      }
      return [];
    }
  }, async () => {
    const data = await context.window.__testHooks.getInitialData();
    assert.equal(transcriptParser.getInitialDataVideoId(data), 'kxpbdFMgPJ4');
    assert.equal(transcriptParser.findTranscriptParams(data), 'current-params');
    await context.window.__testHooks.getPlayerResponse();
    await context.window.__testHooks.getYouTubeConfig();
    assert.equal(queryCount, 1, 'inline script texts should be cached per extraction');
  });

  await withPage({
    querySelectorAll: selector => selector === 'script'
      ? [{ textContent: 'var ytInitialData = {"getTranscriptEndpoint":{"params":"mock-params"}};' }]
      : []
  }, async () => {
    const data = await context.window.__testHooks.getInitialData();
    assert.equal(transcriptParser.getInitialDataVideoId(data), null);
    assert.equal(transcriptParser.findTranscriptParams(data), 'mock-params');
  });
});

test('finds transcript params in current YouTube page data shape', () => {
  const data = {
    engagementPanels: [
      {
        engagementPanelSectionListRenderer: {
          content: {
            continuationItemRenderer: {
              continuationEndpoint: {
                getTranscriptEndpoint: {
                  params: 'transcript-param-token'
                }
              }
            }
          }
        }
      }
    ]
  };

  assert.equal(transcriptParser.findTranscriptParams(data), 'transcript-param-token');
});

test('finds transcript params in older player response shape', () => {
  const data = {
    engagementPanels: [
      {
        engagementPanelSectionListRenderer: {
          content: {
            structuredDescriptionContentRenderer: {
              items: [
                {
                  videoDescriptionTranscriptSectionRenderer: {
                    openTranscriptCommand: {
                      serializedShareEntity: 'older-transcript-param-token'
                    }
                  }
                }
              ]
            }
          }
        }
      }
    ]
  };

  assert.equal(transcriptParser.findTranscriptParams(data), 'older-transcript-param-token');
});

test('extracts transcript lines from nested Innertube response data', () => {
  const data = {
    actions: [
      {
        updateEngagementPanelAction: {
          content: {
            transcriptRenderer: {
              content: {
                transcriptSearchPanelRenderer: {
                  body: {
                    transcriptSegmentListRenderer: {
                      initialSegments: [
                        {
                          transcriptSegmentRenderer: {
                            snippet: {
                              runs: [{ text: 'first ' }, { text: 'line' }]
                            }
                          }
                        },
                        {
                          transcriptSectionHeaderRenderer: {
                            snippet: {
                              runs: [{ text: 'section' }]
                            }
                          }
                        },
                        {
                          wrapper: {
                            transcriptSegmentRenderer: {
                              snippet: {
                                runs: [{ text: 'second line' }]
                              }
                            }
                          }
                        }
                      ]
                    }
                  }
                }
              }
            }
          }
        }
      }
    ]
  };

  assert.equal(
    transcriptParser.extractTextFromInnertube(data),
    'first line\nsection\nsecond line'
  );
});

test('cleans YouTube transcript timestamps from visible rows', () => {
  const rows = [
    '0:00My number one bullet point is this',
    '1 minute, 5 secondsthe difference between being an investor and a trader',
    '1 hour, 2 minutes, 43 secondsGod, family, friends.'
  ];

  assert.deepEqual(rows.map(transcriptParser.cleanTranscriptLine), [
    'My number one bullet point is this',
    'the difference between being an investor and a trader',
    'God, family, friends.'
  ]);
});

test('extracts visible transcript text when YouTube page data calls fail', () => {
  const visibleText = [
    'Legendary Trader Paul Tudor Jones on AI Risk, Bubbles and Buffett',
    'Chapters',
    'Transcript',
    'Search transcript',
    'Search transcript',
    'Chapter 1: Intro',
    '0:00My number one bullet point is you are going to make your money by riding a trend.',
    '0:077 secondsyou can be like Warren Buffett.',
    'Chapter 2: The Kindest Thing (first)',
    '1:051 minute, 5 secondsthe difference between being an investor and being a trader.',
    'All',
    'From Invest Like The Best'
  ].join('\n');

  assert.deepEqual(Array.from(transcriptParser.extractTranscriptFromVisibleText(visibleText)), [
    'My number one bullet point is you are going to make your money by riding a trend.',
    'you can be like Warren Buffett.',
    'the difference between being an investor and being a trader.'
  ]);
});

 test('preserves prose and sanitizes device filenames', () => {
  for (const text of ['1 second is enough', '2 seconds later it broke']) assert.equal(transcriptParser.cleanTranscriptLine(text), text);
  for (const [input, output] of [[' CON ', 'CON_'], ['CON.', 'CON_'], ['CON.txt', 'CON_.txt'], ['aux.txt', 'aux_.txt']]) assert.equal(transcriptParser.sanitizeFilename(input), output);
  assert.deepEqual(Array.from(transcriptParser.extractTranscriptFromVisibleText('Transcript\nSearch transcript\nFrom the beginning we knew this would be hard.\nAll')), ['From the beginning we knew this would be hard.']);
 });
 test('validates caption destinations', () => {
  assert.equal(youtubeUrl.isAllowedCaptionUrl('https://www.youtube.com/api/timedtext?v=aaaaaaaaaaa'), true);
  for (const url of ['http://www.youtube.com/api/timedtext', 'https://evil.example/api/timedtext', 'https://www.youtube.com/redirect', 'https://www.youtube.com.evil.example/api/timedtext']) assert.equal(youtubeUrl.isAllowedCaptionUrl(url), false);
 });
 test('joins JSON3 append events and preserves explicit line breaks', () => {
  const parse = transcriptParser.extractTextFromJson3;
  assert.equal(parse({events: [{segs: [{utf8: 'hello'}]}, {aAppend: true, segs: [{utf8: ' world\nnext'}]}, {segs: [{utf8: '  '}]}]}), 'hello world\nnext');
  assert.throws(() => parse({}), /Invalid JSON3/);
  assert.throws(() => parse({events: [{segs: [{utf8: '  '}]}]}), /Transcript data empty/);
 });
test('formats output with full and minimal metadata', () => {
  assert.equal(
    transcriptParser.formatOutput({
      title: 'Sample Title',
      channelName: 'Sample Channel',
      publishDate: 'November 6, 2026',
      description: 'Short summary',
      videoId: 'kxpbdFMgPJ4',
      channelUrl: 'https://www.youtube.com/channel/UC12345_abc-XYZ',
      transcript: 'Line one\nLine two'
    }),
    [
      'Sample Title',
      'Sample Channel',
      'November 6, 2026',
      'Short summary',
      'https://www.youtube.com/watch?v=kxpbdFMgPJ4',
      'https://www.youtube.com/channel/UC12345_abc-XYZ',
      '',
      'Line one\nLine two'
    ].join('\n')
  );
  assert.equal(
    transcriptParser.formatOutput({
      title: 'Only Title',
      channelName: null,
      publishDate: null,
      description: null,
      videoId: 'kxpbdFMgPJ4',
      channelUrl: null,
      transcript: 'Hello'
    }),
    'Only Title\nhttps://www.youtube.com/watch?v=kxpbdFMgPJ4\n\nHello'
  );
});
test('formats a date-only publish date as that calendar day', () => {
  const format = transcriptParser.formatPublishDate;
  const now = new Date('2026-11-05T12:00:00Z');
  assert.equal(format('2026-11-06', now), 'November 6, 2026');
  assert.equal(format('2026-11-07', now), 'November 7, 2026');
  assert.equal(format('2026-11-08', now), null);
  assert.equal(format('2026-11-09', now), null);
  assert.equal(format('2026-02-31', now), null);
  assert.equal(format('2005-01-01', now), 'January 1, 2005');
  assert.equal(format('2004-12-31', now), null);
});

test('keeps date-only publish dates on the same calendar day west and east of UTC', () => {
  const runner = path.join(__dirname, 'publish-date-tz.js');
  const expectedInstant = {
    'America/Los_Angeles': 'November 5, 2026',
    'Asia/Tokyo': 'November 6, 2026'
  };

  for (const [tz, instant] of Object.entries(expectedInstant)) {
    const run = spawnSync(process.execPath, [runner], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH || '', TZ: tz }
    });
    assert.equal(run.status, 0, `${tz}\n${run.stdout}\n${run.stderr}`);
    const parsed = JSON.parse(run.stdout);
    assert.equal(parsed.dateOnly, 'November 6, 2026', tz);
    assert.equal(parsed.slash, 'November 6, 2026', tz);
    assert.equal(parsed.instant, instant, tz);
  }
});

test('supports current and legacy panel and row selectors', () => {
 const selectors = context.window.__testHooks.transcriptDomSelectors();
 assert.match(selectors.panels[0], /engagement-panel-searchable-transcript/);
 assert.match(selectors.panels[1], /PAmodern_transcript_view/);
 assert.match(selectors.panels[2], /engagement-panel-transcript/);
 assert.deepEqual(Array.from(selectors.segments), ['ytd-transcript-segment-renderer', 'transcript-segment-view-model']);
});

test('does not read player expandos in the isolated world', () => {
 for (const relPath of ['content.js', 'lib/youtube-url.js', 'lib/transcript-parser.js']) {
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', relPath), 'utf8'), /__data|player_/, relPath);
 }
});

test('rejects unsafe channelId values when building channelUrl', async () => {
  const invalidScript = {
    textContent: `ytInitialPlayerResponse = ${JSON.stringify({
      videoDetails: {
        videoId: 'kxpbdFMgPJ4',
        title: 'Channel Test',
        channelId: 'UC12345\nhttps://evil.example/'
      }
    })};`
  };
  await withPage({
    querySelector: () => null,
    querySelectorAll: selector => selector === 'script' ? [invalidScript] : []
  }, async () => {
    const metadata = await context.window.__testHooks.extractMetadata();
    assert.equal(metadata.channelUrl, null);
  });

  const validScript = {
    textContent: `ytInitialPlayerResponse = ${JSON.stringify({
      videoDetails: {
        videoId: 'kxpbdFMgPJ4',
        title: 'Channel Test',
        channelId: 'UC12345_abc-XYZ'
      }
    })};`
  };
  await withPage({
    querySelector: () => null,
    querySelectorAll: selector => selector === 'script' ? [validScript] : []
  }, async () => {
    const metadata = await context.window.__testHooks.extractMetadata();
    assert.equal(metadata.channelUrl, 'https://www.youtube.com/channel/UC12345_abc-XYZ');
  });
});

test('resets extraction state and caches when chrome.runtime.connect throws', async () => {
  const savedConnect = context.chrome.runtime.connect;
  const savedSendMessage = context.chrome.runtime.sendMessage;
  const savedError = console.error;
  const sent = [];
  context.chrome.runtime.connect = () => { throw new Error('Context invalidated'); };
  context.chrome.runtime.sendMessage = msg => { sent.push(msg); };
  console.error = () => {};
  try {
    await context.window.__testHooks.performExtraction('markdown', {
      videoId: 'kxpbdFMgPJ4',
      title: 'Test',
      captionTracks: []
    });
    assert.equal(context.window.__testHooks.isExtractionInProgress(), false);
    assert.equal(context.window.__testHooks.hasCachedState(), false);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'EXTRACTION_ERROR');
  } finally {
    context.chrome.runtime.connect = savedConnect;
    context.chrome.runtime.sendMessage = savedSendMessage;
    console.error = savedError;
  }
});

test('reads saved logged-out modern watch rows ahead of the hidden searchable shell', async () => {
 for (const file of ['watch-modern.html', 'watch-untargeted.html']) {
 const html = fs.readFileSync(path.join(__dirname, 'fixtures', file), 'utf8');
 const rows = [...html.matchAll(/<transcript-segment-view-model[^>]*>([\s\S]*?)<\/transcript-segment-view-model>/g)].map(match => {
  const text = match[1].match(/<span[^>]*>([^<]+)<\/span>/)[1];
  const capturedTimestamp = match[1].match(/class="ytwTranscriptSegmentViewModelTimestamp">([^<]+)/)[1];
  // Distinct cues can share the same displayed second.
  const timestamp = file === 'watch-untargeted.html' ? '0:00' : capturedTimestamp;
  return {getAttribute: () => null, querySelector: selector => ({textContent: selector.includes('segment-text') ? text : timestamp})};
 });
 const panel = {scrollTop: 0, clientHeight: 300, contains: () => true,
   getAttribute: () => 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED',
   querySelector: () => rows[0], querySelectorAll: () => rows};
 const emptyPanel = {querySelector: () => null, querySelectorAll: () => [], getAttribute: () => 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN'};
 const oldQuery = context.document.querySelector;
 context.document.querySelector = selector => selector.includes(file === 'watch-modern.html' ? 'PAmodern_transcript_view' : ':has(transcript-segment-view-model)') ? panel : selector.includes('searchable-transcript') ? emptyPanel : null;
 try {
  const result = await context.window.__testHooks.extractFromDOM();
  assert.equal(result.transcript.split('\n').length, rows.length);
  assert.equal(result.transcript.split('\n')[0], 'Fixture sentence 1.');
  assert.equal(panel.scrollTop, 0);
 } finally {context.document.querySelector = oldQuery;}
 }
});

test('accepts only the current video snapshot', () => {
 const snapshot = {videoId: 'kxpbdFMgPJ4', title: 'Current'};
 assert.equal(context.window.__testHooks.acceptSnapshot(snapshot), snapshot);
 assert.equal(context.window.__testHooks.acceptSnapshot({videoId: 'dQw4w9WgXcQ'}), null);
 assert.equal(context.window.__testHooks.acceptSnapshot(null), null);
});

function transcriptSegment(text) {
  return {
    getAttribute: () => null,
    querySelector: selector => ({ textContent: selector.includes('segment-text') ? text : '0:01' })
  };
}

function transcriptPanel(rows) {
  return {
    scrollTop: 0,
    clientHeight: 300,
    contains: () => true,
    getAttribute: () => 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED',
    querySelector: () => rows[0],
    querySelectorAll: () => rows
  };
}

async function withPage(setup, fn) {
  const saved = {
    querySelector: context.document.querySelector,
    querySelectorAll: context.document.querySelectorAll,
    documentElement: context.document.documentElement,
    title: context.document.title,
    body: context.document.body,
    innerText: context.document.body?.innerText,
    DOMParser: context.DOMParser,
    MutationObserver: context.MutationObserver,
    fetch: context.fetch,
    setTimeout: context.setTimeout,
    clearTimeout: context.clearTimeout,
    warn: console.warn
  };
  const warnings = [];
  console.warn = (...args) => warnings.push(args.map(String).join(' '));
  context.window.__testHooks.resetExtractionCache();
  try {
    if (setup.querySelector) context.document.querySelector = setup.querySelector;
    if (setup.querySelectorAll) context.document.querySelectorAll = setup.querySelectorAll;
    if (setup.documentElement) context.document.documentElement = setup.documentElement;
    if (setup.title !== undefined) context.document.title = setup.title;
    if (Object.prototype.hasOwnProperty.call(setup, 'body')) context.document.body = setup.body;
    if (setup.innerText !== undefined && context.document.body) context.document.body.innerText = setup.innerText;
    if (setup.DOMParser) context.DOMParser = setup.DOMParser;
    if (setup.MutationObserver) context.MutationObserver = setup.MutationObserver;
    if (setup.fetch) context.fetch = setup.fetch;
    if (setup.setTimeout) context.setTimeout = setup.setTimeout;
    else if (setup.immediateTimers) context.setTimeout = callback => { callback(); return 0; };
    if (setup.clearTimeout) context.clearTimeout = setup.clearTimeout;
    return await fn(warnings);
  } finally {
    context.document.querySelector = saved.querySelector;
    context.document.querySelectorAll = saved.querySelectorAll;
    context.document.documentElement = saved.documentElement;
    context.document.title = saved.title;
    context.document.body = saved.body;
    if (context.document.body) context.document.body.innerText = saved.innerText;
    context.DOMParser = saved.DOMParser;
    context.MutationObserver = saved.MutationObserver;
    if (saved.fetch) context.fetch = saved.fetch;
    else delete context.fetch;
    context.setTimeout = saved.setTimeout;
    context.clearTimeout = saved.clearTimeout;
    console.warn = saved.warn;
  }
}

test('returns the visible panel transcript without calling data fallbacks', async () => {
  const panel = transcriptPanel([transcriptSegment('Panel sentence.')]);
  await withPage({
    immediateTimers: true,
    querySelector: selector => selector.includes('engagement-panel') || selector.includes('transcript-segment') ? panel : null,
    fetch: () => { throw new Error('data fallback ran'); }
  }, async () => {
    const transcript = await context.window.__testHooks.extractTranscript('kxpbdFMgPJ4');
    assert.equal(transcript, 'Panel sentence.');
    assert.equal(panel.scrollTop, 0);
  });
});

test('keeps an empty caption response and a failed transcript call from hiding later text', async () => {
  const player = {
    videoDetails: { videoId: 'kxpbdFMgPJ4', title: 'Current' },
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [{
          baseUrl: 'https://www.youtube.com/api/timedtext?v=kxpbdFMgPJ4&lang=en',
          languageCode: 'en'
        }]
      }
    },
    getTranscriptEndpoint: { params: 'transcript-params' }
  };
  const scripts = [
    { textContent: `ytInitialPlayerResponse = ${JSON.stringify(player)};` },
    { textContent: '"INNERTUBE_API_KEY":"x","INNERTUBE_CONTEXT":{"client":{"hl":"en"}},"INNERTUBE_CLIENT_VERSION":"1"' }
  ];
  const calls = [];
  const started = Date.now();
  await withPage({
    querySelector: () => null,
    querySelectorAll: selector => selector === 'script' ? scripts : [],
    documentElement: { lang: 'en' },
    innerText: 'Transcript\nSearch transcript\nHello from the visible panel.\nAll',
    fetch: async url => {
      calls.push(String(url));
      if (String(url).includes('get_transcript')) {
        return { ok: false, status: 400, text: async () => '{"error":{"status":"FAILED_PRECONDITION"}}' };
      }
      return { ok: true, status: 200, text: async () => '' };
    }
  }, async warnings => {
    const transcript = await context.window.__testHooks.extractTranscript('kxpbdFMgPJ4');
    assert.equal(transcript, 'Hello from the visible panel.');
    assert.ok(calls.some(url => url.includes('fmt=json3')), JSON.stringify({ calls, warnings }));
    assert.ok(calls.some(url => url.includes('get_transcript')));
    assert.ok(calls.some(url => url.includes('/api/timedtext?lang=')));
    assert.equal(warnings.length, 0);
    assert.ok(Date.now() - started < 1000);
  });
});

// Models the saved panels: rows and controls are visible only while their
// panel is expanded, and a panel's own close control hides it.
function closeControlsPage() {
  const html = fs.readFileSync(path.join(__dirname, 'fixtures', 'watch-close-controls.html'), 'utf8');
  const expanded = 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';
  const isOpen = panel => panel.visibility === expanded;
  const button = (attrs, onClick, visible) => {
    const getAttribute = name => attrs.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1] ?? null;
    return { clicks: 0, getAttribute, getClientRects: () => visible() ? [1] : [], click() { this.clicks++; onClick?.(); } };
  };
  const panels = [...html.matchAll(/<ytd-engagement-panel-section-list-renderer target-id="([^"]+)" visibility="([^"]+)">([\s\S]*?)<\/ytd-engagement-panel-section-list-renderer>/g)]
    .map(([, id, visibility, body]) => {
      const panel = { id, visibility, scrollTop: 0, clientHeight: 300, contains: () => true };
      panel.getAttribute = name => name === 'visibility' ? panel.visibility : name === 'target-id' ? id : null;
      panel.rows = [...body.matchAll(/<span[^>]*>([^<]+)<\/span>/g)].map(match => transcriptSegment(match[1]));
      panel.buttons = [...body.matchAll(/<button\b([^>]*)>/g)].map(([, attrs]) =>
        button(attrs, /aria-label="Close/.test(attrs) ? () => { panel.visibility = 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN'; } : null, () => isOpen(panel)));
      panel.querySelector = selector => isOpen(panel) && selector.includes('transcript-segment') ? panel.rows[0] : null;
      panel.querySelectorAll = selector => selector.includes('button') ? panel.buttons
        : isOpen(panel) && selector.includes('transcript-segment') ? panel.rows : [];
      return panel;
    });
  const modern = panels.find(panel => panel.id === 'PAmodern_transcript_view');
  const legacy = panels.find(panel => panel.id === 'engagement-panel-searchable-transcript');
  const showTranscript = button('', () => { modern.visibility = expanded; }, () => true);
  // A visible generic close control outside the transcript panels.
  const pageClose = button(' aria-label="Close"', null, () => true);
  const page = {
    immediateTimers: true,
    querySelector: selector => {
      if (selector.includes(',')) return panels.find(isOpen)?.rows[0] || null;
      const target = selector.match(/target-id="([^"]+)"/)?.[1];
      if (target) return panels.find(panel => panel.id === target) || null;
      if (selector.startsWith('button[aria-label*="transcript"')) return legacy.buttons.find(b => /transcript/i.test(b.getAttribute('aria-label')));
      if (selector === 'ytd-video-description-transcript-section-renderer button') return showTranscript;
      return null;
    },
    querySelectorAll: selector => selector.includes('button') ? [pageClose, ...legacy.buttons, ...modern.buttons]
      : [page.querySelector(selector)].filter(Boolean)
  };
  return { page, modern, legacy, showTranscript, pageClose };
}

test('closes the saved modern transcript panel this extraction opened', async () => {
  const { page, modern, legacy, showTranscript, pageClose } = closeControlsPage();
  await withPage(page, async () => {
    const result = await context.window.__testHooks.extractFromDOM();
    assert.equal(result.transcript, 'Fixture sentence 1.\nFixture sentence 2.\nFixture sentence 3.');
  });
  assert.equal(showTranscript.clicks, 1);
  assert.equal(modern.visibility, 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN');
  assert.equal(modern.buttons.find(b => b.getAttribute('aria-label') === 'Close').clicks, 1);
  assert.ok(legacy.buttons.every(b => b.clicks === 0), 'the hidden legacy panel is not touched');
  assert.equal(pageClose.clicks, 0, 'a close control outside the panel is not clicked');
  assert.equal(modern.scrollTop, 0);
});

test('leaves the saved modern transcript panel open when it was already open', async () => {
  const { page, modern, showTranscript } = closeControlsPage();
  modern.visibility = 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';
  await withPage(page, async () => {
    const result = await context.window.__testHooks.extractFromDOM();
    assert.equal(result.transcript.split('\n').length, 3);
  });
  assert.equal(showTranscript.clicks, 0);
  assert.equal(modern.visibility, 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED');
  assert.ok(modern.buttons.every(b => b.clicks === 0));
});

test('leaves an already open transcript panel open', async () => {
  const panel = transcriptPanel([transcriptSegment('Already open.')]);
  const close = {
    clicked: false,
    getAttribute: () => 'Close transcript',
    getClientRects: () => [1],
    click() { this.clicked = true; }
  };
  await withPage({
    immediateTimers: true,
    querySelector: selector => selector.includes('engagement-panel') || selector.includes('transcript-segment') ? panel : null,
    querySelectorAll: selector => selector.includes('button') ? [close] : [panel]
  }, async () => {
    const result = await context.window.__testHooks.extractFromDOM();
    assert.equal(result.transcript, 'Already open.');
    assert.equal(close.clicked, false);
  });
});

test('continues extraction when one method throws without a message', async () => {
  await withPage({
    querySelector: () => { throw Object.create(null); },
    querySelectorAll: () => [],
    documentElement: { lang: 'en' },
    innerText: 'Transcript\nSearch transcript\nStill available.\nAll',
    fetch: async () => ({ ok: true, status: 200, text: async () => '' })
  }, async () => {
    const transcript = await context.window.__testHooks.extractTranscript('kxpbdFMgPJ4');
    assert.equal(transcript, 'Still available.');
  });
});

for (const visible of [false, true]) {
  test(`network timeout ${visible ? 'still permits visible-text fallback' : 'is preserved when no transcript succeeds'}`, async () => {
    await withPage({
      immediateTimers: true,
      querySelector: () => null,
      querySelectorAll: () => [],
      documentElement: { lang: 'en' },
      innerText: visible ? 'Transcript\nSearch transcript\nAvailable after timeout.\nAll' : '',
      fetch: async () => { const error = new Error('aborted'); error.name = 'AbortError'; throw error; }
    }, async () => {
      const result = context.window.__testHooks.extractTranscript('kxpbdFMgPJ4');
      if (visible) assert.equal(await result, 'Available after timeout.');
      else await assert.rejects(result, error => error.code === 'NETWORK_TIMEOUT');
    });
  });
}

test('cleanTranscriptLine strips zero-second a11y timestamps and zero-width chars while preserving prose', () => {
  assert.equal(transcriptParser.cleanTranscriptLine('1 minuteHello world'), 'Hello world');
  assert.equal(transcriptParser.cleanTranscriptLine('2 minutesWelcome back'), 'Welcome back');
  assert.equal(transcriptParser.cleanTranscriptLine('1 hourOpening remarks'), 'Opening remarks');
  assert.equal(transcriptParser.cleanTranscriptLine('1 hour, 2 minutesNext topic'), 'Next topic');
  assert.equal(transcriptParser.cleanTranscriptLine('1:00\u200B1 minute\uFEFFCleaned text'), 'Cleaned text');
  assert.equal(transcriptParser.cleanTranscriptLine('\uFEFFHello\u200B world'), 'Hello world');
  for (const prose of [
    '1 minute later',
    '2 hours ago',
    '1 second is enough',
    '1 hour, 2 minutes ago',
    '1 minute, 5 seconds later'
  ]) {
    assert.equal(transcriptParser.cleanTranscriptLine(prose), prose);
  }
});

test('decodeXmlEntities decodes standard and numeric entities in a single pass and rejects parsererror XML', () => {
  assert.equal(
    transcriptParser.decodeXmlEntities('Tom &amp; Jerry &lt;3&gt; &quot;hi&quot; &apos;ok&apos; &#39;a&#x27; &#X21;'),
    'Tom & Jerry <3> "hi" \'ok\' \'a\' !'
  );
  assert.equal(transcriptParser.decodeXmlEntities('&amp;lt;not-a-tag&amp;gt;'), '&lt;not-a-tag&gt;');
  assert.equal(transcriptParser.decodeXmlEntities('&#128512; &#999999999; &#55296;'), '😀 &#999999999; &#55296;');

  const errorDoc = {
    querySelector: sel => sel === 'parsererror' ? { textContent: 'bad xml' } : null,
    querySelectorAll: () => [{ textContent: 'ignored' }]
  };
  const goodDoc = {
    querySelector: () => null,
    querySelectorAll: sel => sel === 'text' ? [
      { textContent: 'Don&#39;t &amp; won&#x27;t' },
      { textContent: 'Line &quot;two&quot;' }
    ] : []
  };

  return withPage({
    DOMParser: class {
      parseFromString(xml) {
        return xml.includes('<broken') ? errorDoc : goodDoc;
      }
    }
  }, () => {
    assert.throws(() => context.window.__testHooks.extractTextFromXML('<broken'), /Failed to parse XML transcript/);
    assert.equal(
      context.window.__testHooks.extractTextFromXML('<transcript><text>ok</text></transcript>'),
      'Don\'t & won\'t\nLine "two"'
    );
  });
});

test('ignores hidden panels with mounted rows and opens transcript cleanly instead', async () => {
  let opened = false;
  const rows = [transcriptSegment('0:00Hello from panel')];
  const hiddenThenExpanded = {
    visibility: 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN',
    scrollTop: 0,
    clientHeight: 300,
    scrollHeight: 300,
    contains: () => true,
    getAttribute(name) {
      return name === 'visibility' ? this.visibility : name === 'target-id' ? 'PAmodern_transcript_view' : null;
    },
    querySelector: selector => selector.includes('transcript-segment') ? rows[0] : null,
    querySelectorAll: selector => selector.includes('transcript-segment') ? rows : selector.includes('button') ? [closeBtn] : []
  };
  const closeBtn = {
    clicks: 0,
    getAttribute: name => name === 'aria-label' ? 'Close' : null,
    getClientRects: () => hiddenThenExpanded.visibility === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED' ? [1] : [],
    click() { this.clicks++; hiddenThenExpanded.visibility = 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN'; }
  };
  const showBtn = {
    clicks: 0,
    getAttribute: name => name === 'aria-label' ? 'Show transcript' : null,
    getClientRects: () => [1],
    click() { this.clicks++; opened = true; hiddenThenExpanded.visibility = 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED'; }
  };

  await withPage({
    immediateTimers: true,
    querySelector: selector => {
      if (selector.includes('PAmodern_transcript_view')) return hiddenThenExpanded;
      if (selector.includes('ytd-transcript-segment-renderer, ytd-engagement-panel-section-list-renderer transcript-segment-view-model')) {
        return opened ? rows[0] : null;
      }
      if (selector === 'ytd-video-description-transcript-section-renderer button') return showBtn;
      return null;
    },
    querySelectorAll: selector => {
      if (selector.includes('PAmodern_transcript_view')) return [hiddenThenExpanded];
      if (opened && selector.includes('transcript-segment')) return rows;
      return [];
    }
  }, async () => {
    const result = await context.window.__testHooks.extractFromDOM();
    assert.equal(showBtn.clicks, 1, 'should open hidden panel even though it already has mounted rows');
    assert.equal(closeBtn.clicks, 1, 'should close panel it opened');
    assert.equal(result.transcript, 'Hello from panel', 'should clean 0:00Hello segment text');
  });
});

test('never clicks Close transcript or #visibility-button controls as open trigger', async () => {
  const closeTranscript = {
    clicks: 0,
    getAttribute: name => name === 'aria-label' ? 'Close transcript' : null,
    textContent: 'Close transcript',
    getClientRects: () => [1],
    closest: () => null,
    click() { this.clicks++; }
  };
  const visibilityBtn = {
    clicks: 0,
    getAttribute: name => name === 'aria-label' ? 'Transcript toggle' : null,
    textContent: 'Transcript',
    getClientRects: () => [1],
    closest: sel => sel === '#visibility-button' ? {} : null,
    click() { this.clicks++; }
  };
  const showTranscript = {
    clicks: 0,
    getAttribute: name => name === 'aria-label' ? 'Show transcript' : null,
    textContent: 'Show transcript',
    getClientRects: () => [1],
    closest: () => null,
    click() { this.clicks++; }
  };

  await withPage({
    querySelector: selector => {
      if (selector.startsWith('button[aria-label*="transcript"')) return closeTranscript;
      if (selector === 'ytd-video-description-transcript-section-renderer button') return showTranscript;
      return null;
    },
    querySelectorAll: selector => {
      if (selector.startsWith('button[aria-label*="transcript"')) return [closeTranscript, visibilityBtn, showTranscript];
      return [closeTranscript, visibilityBtn];
    }
  }, () => {
    const trigger = context.window.__testHooks.findTranscriptTrigger();
    assert.equal(trigger, showTranscript);
  });
});

test('accepts untargeted non-hidden panel without visibility attribute', async () => {
  const rows = [transcriptSegment('Untargeted cue 1'), transcriptSegment('Untargeted cue 2')];
  const untargetedPanel = {
    scrollTop: 0,
    clientHeight: 300,
    scrollHeight: 300,
    contains: () => true,
    getAttribute: () => null,
    querySelector: () => rows[0],
    querySelectorAll: () => rows
  };

  await withPage({
    querySelector: selector => selector.includes(':has(transcript-segment-view-model)') ? untargetedPanel : null
  }, async () => {
    const result = await context.window.__testHooks.extractFromDOM();
    assert.equal(result.transcript, 'Untargeted cue 1\nUntargeted cue 2');
  });
});

test('waitForElement observes #panels root, checks the first mutation and coalesces subsequent mutations, and guards missing body', async () => {
  const panelsRoot = { id: 'panels' };
  const observed = [];
  let triggerMutations = null;
  let matchAvailable = false;
  let queryCount = 0;
  const scheduled = [];
  const cleared = [];

  class FakeMutationObserver {
    constructor(cb) {
      triggerMutations = cb;
      this.disconnected = false;
    }
    observe(target, opts) {
      observed.push({ target, opts, observer: this });
    }
    disconnect() {
      this.disconnected = true;
    }
  }

  await withPage({
    MutationObserver: FakeMutationObserver,
    querySelector: selector => {
      if (selector === '#panels') return panelsRoot;
      if (selector === '.target') {
        queryCount++;
        return matchAvailable ? { id: 'found' } : null;
      }
      return null;
    },
    setTimeout: (fn, delay) => {
      const id = scheduled.length + 1;
      scheduled.push({ id, fn, delay, active: true });
      return id;
    },
    clearTimeout: id => {
      cleared.push(id);
      const entry = scheduled.find(item => item.id === id);
      if (entry) entry.active = false;
    }
  }, async () => {
    const promise = context.window.__testHooks.waitForElement('.target', 5000);
    assert.equal(observed.length, 1);
    assert.equal(observed[0].target, panelsRoot);
    assert.equal(observed[0].opts.attributes, true);

    // Fire multiple mutations in burst; only one 50ms timer should be scheduled.
    triggerMutations();
    triggerMutations();
    triggerMutations();
    const coalesceTimers = scheduled.filter(t => t.delay === 50);
    assert.equal(coalesceTimers.length, 1);
    assert.equal(queryCount, 2, 'initial check and first mutation');

    matchAvailable = true;
    coalesceTimers[0].fn();
    const resolved = await promise;
    assert.deepEqual(resolved, { id: 'found' });
    assert.equal(observed[0].observer.disconnected, true);
    assert.ok(cleared.includes(scheduled.find(t => t.delay === 5000).id), 'timeout cleared on resolve');
  });

  // Guard !document.body when no panel container exists.
  await withPage({
    body: null,
    querySelector: () => null,
    querySelectorAll: () => []
  }, async () => {
    await assert.rejects(
      context.window.__testHooks.waitForElement('.target', 5000),
      /document body unavailable/
    );
  });
});

test('extractFromDOM exits immediately on non-scrollable or immovable scroll container', async () => {
  let timerCalls = 0;
  const rows = [transcriptSegment('Only cue')];
  const nonScrollable = {
    scrollTop: 0,
    clientHeight: 300,
    scrollHeight: 300,
    contains: () => true,
    getAttribute: () => 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED',
    querySelector: () => rows[0],
    querySelectorAll: () => rows
  };

  await withPage({
    querySelector: selector => selector.includes('PAmodern_transcript_view') ? nonScrollable : null,
    setTimeout: fn => { timerCalls++; fn(); return 0; }
  }, async () => {
    const res = await context.window.__testHooks.extractFromDOM();
    assert.equal(res.transcript, 'Only cue');
    assert.equal(timerCalls, 0, 'non-scrollable container should not wait on timers');
  });

  // Container claims scrollHeight > clientHeight, but scrollTop refuses to advance.
  const stuckScroller = {
    get scrollTop() { return 0; },
    set scrollTop(_) {},
    clientHeight: 300,
    scrollHeight: 900,
    contains: () => true,
    getAttribute: () => 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED',
    querySelector: () => rows[0],
    querySelectorAll: () => rows
  };

  await withPage({
    querySelector: selector => selector.includes('PAmodern_transcript_view') ? stuckScroller : null,
    setTimeout: fn => { timerCalls++; fn(); return 0; }
  }, async () => {
    const res = await context.window.__testHooks.extractFromDOM();
    assert.equal(res.transcript, 'Only cue');
    assert.equal(res.truncated, true);
    assert.equal(timerCalls, 0, 'stuck scrollTop should exit immediately');
  });
});

test('overlapping scroll collects >20 steps, preserves duplicate same-second phrases, and marks truncation at cap', async () => {
  // Build 120 virtualized rows of 50px each (scrollHeight = 6000, clientHeight = 200, step = 170 => ~35 steps).
  const allRows = Array.from({ length: 120 }, (_, i) => {
    const isDup = i === 10 || i === 11;
    const timestamp = isDup ? '0:10' : `${Math.floor(i / 60)}:${String(i % 60).padStart(2, '0')}`;
    const text = isDup ? 'Repeated phrase' : `Line ${i}`;
    return {
      top: i * 50,
      getAttribute: () => null,
      querySelector: selector => ({ textContent: selector.includes('segment-text') ? text : timestamp })
    };
  });

  const scrollPositions = [];
  const virtualPanel = {
    _scrollTop: 0,
    get scrollTop() { return this._scrollTop; },
    set scrollTop(v) {
      this._scrollTop = Math.max(0, Math.min(this.scrollHeight - this.clientHeight, v));
      scrollPositions.push(this._scrollTop);
    },
    clientHeight: 200,
    scrollHeight: 6000,
    contains: () => true,
    getAttribute: () => 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED',
    visibleRows() {
      const start = this._scrollTop;
      const end = start + this.clientHeight;
      return allRows.filter(r => r.top + 50 > start && r.top < end);
    },
    querySelector: () => virtualPanel.visibleRows()[0] || null,
    querySelectorAll: () => virtualPanel.visibleRows()
  };

  await withPage({
    immediateTimers: true,
    querySelector: selector => selector.includes('PAmodern_transcript_view') ? virtualPanel : null
  }, async warnings => {
    const res = await context.window.__testHooks.extractFromDOM();
    const lines = res.transcript.split('\n');
    assert.equal(lines.length, 120);
    assert.equal(lines[10], 'Repeated phrase');
    assert.equal(lines[11], 'Repeated phrase');
    assert.equal(lines[119], 'Line 119');
    assert.equal(res.truncated, false);
    assert.equal(warnings.length, 0);
    // Verify overlapping step size floor(200 * 0.85) = 170.
    assert.equal(scrollPositions[0], 170);
    assert.equal(scrollPositions[1], 340);
    assert.ok(scrollPositions.length > 25, 'exceeds previous 20-step limit');
    assert.equal(virtualPanel.scrollTop, 0, 'restores original scrollTop');
  });

  // Verify truncation warning and flag when scroll cap (200 steps) is reached while rows keep growing.
  const hugePanel = {
    _scrollTop: 0,
    get scrollTop() { return this._scrollTop; },
    set scrollTop(v) { this._scrollTop = Math.max(0, Math.min(this.scrollHeight - this.clientHeight, v)); },
    clientHeight: 100,
    scrollHeight: 100000,
    contains: () => true,
    getAttribute: () => 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED',
    currentRow() {
      const idx = Math.floor(this._scrollTop / 85);
      return {
        getAttribute: () => String(idx * 1000),
        querySelector: selector => ({ textContent: selector.includes('segment-text') ? `Huge line ${idx}` : `0:${idx}` })
      };
    },
    querySelector: () => hugePanel.currentRow(),
    querySelectorAll: () => [hugePanel.currentRow()]
  };

  await withPage({
    immediateTimers: true,
    querySelector: selector => selector.includes('PAmodern_transcript_view') ? hugePanel : null
  }, async warnings => {
    const res = await context.window.__testHooks.extractFromDOM();
    assert.equal(res.truncated, true);
    assert.equal(res.transcript.split('\n').length, 201);
    assert.ok(warnings.some(w => w.includes('truncated')), 'logs truncation warning');
  });
});

test('closeOpenedTranscript falls back to #visibility-button button for non-English UIs', () => {
  const nonEnglishClose = {
    clicks: 0,
    getAttribute: name => name === 'aria-label' ? '閉じる' : null,
    getClientRects: () => [1],
    click() { this.clicks++; }
  };
  const panel = {
    querySelectorAll: () => [nonEnglishClose],
    querySelector: selector => selector === '#visibility-button button' ? nonEnglishClose : null
  };
  context.window.__testHooks.closeOpenedTranscript(panel);
  assert.equal(nonEnglishClose.clicks, 1);
});

test('extractFromDOM collapses description expander when it expanded description to reveal trigger', async () => {
  let descExpanded = false;
  let panelOpen = false;
  const rows = [transcriptSegment('Expanded description cue')];
  const expandBtn = {
    clicks: 0,
    getClientRects: () => descExpanded ? [] : [1],
    click() { this.clicks++; descExpanded = true; }
  };
  const collapseBtn = {
    clicks: 0,
    getClientRects: () => descExpanded ? [1] : [],
    click() { this.clicks++; descExpanded = false; }
  };
  const showBtn = {
    clicks: 0,
    getAttribute: () => 'Show transcript',
    getClientRects: () => descExpanded ? [1] : [],
    click() { this.clicks++; panelOpen = true; }
  };
  const panel = {
    scrollTop: 0,
    clientHeight: 300,
    scrollHeight: 300,
    contains: () => true,
    getAttribute: name => name === 'visibility' ? (panelOpen ? 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED' : 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN') : null,
    querySelector: selector => panelOpen && selector.includes('transcript-segment') ? rows[0] : null,
    querySelectorAll: selector => panelOpen && selector.includes('transcript-segment') ? rows : []
  };

  await withPage({
    immediateTimers: true,
    querySelector: selector => {
      if (selector === '#description-inline-expander #expand') return expandBtn;
      if (selector === '#description-inline-expander #collapse') return collapseBtn;
      if (selector === 'ytd-video-description-transcript-section-renderer button') return showBtn;
      if (selector.includes('PAmodern_transcript_view')) return panel;
      if (selector.includes('ytd-transcript-segment-renderer, ytd-engagement-panel-section-list-renderer transcript-segment-view-model')) {
        return panelOpen ? rows[0] : null;
      }
      return null;
    }
  }, async () => {
    const res = await context.window.__testHooks.extractFromDOM();
    assert.equal(res.transcript, 'Expanded description cue');
  });

  assert.equal(expandBtn.clicks, 1);
  assert.equal(collapseBtn.clicks, 1);
});

test('extractMetadata strips leading notification count from document.title fallback', async () => {
  await withPage({
    title: '(9+) Sample Video Title - YouTube',
    querySelector: () => null,
    querySelectorAll: () => []
  }, async () => {
    const metadata = await context.window.__testHooks.extractMetadata();
    assert.equal(metadata.title, 'Sample Video Title');
  });
});

test('rankCaptionTracks filters disallowed URLs and ranks tracks by language and manual/ASR tiers', () => {
  const mk = (id, lang, kind, baseUrl = `https://www.youtube.com/api/timedtext?v=kxpbdFMgPJ4&id=${id}`) =>
    ({ id, languageCode: lang, kind, baseUrl });

  const tracks = [
    mk('bad-host', 'en', undefined, 'https://evil.example/api/timedtext?v=kxpbdFMgPJ4'),
    mk('bad-http', 'en', undefined, 'http://www.youtube.com/api/timedtext?v=kxpbdFMgPJ4'),
    mk('es-asr-1', 'es', 'asr'),
    mk('fr-man-1', 'fr'),
    mk('en-asr-1', 'en', 'asr'),
    mk('en-gb-man', 'en-GB'),
    mk('de-man-2', 'de'),
    mk('en-us-man', 'en-US'),
    mk('en-asr-2', 'en-US', 'asr'),
    mk('ja-asr-2', 'ja', 'asr')
  ];

  const ranked = transcriptParser.rankCaptionTracks(tracks, 'en-US');
  assert.deepEqual(ranked.map(t => t.id), [
    'en-gb-man',
    'en-us-man',
    'en-asr-1',
    'en-asr-2',
    'fr-man-1',
    'de-man-2',
    'es-asr-1',
    'ja-asr-2'
  ]);
  assert.deepEqual(transcriptParser.rankCaptionTracks([], 'en'), []);
  assert.deepEqual(transcriptParser.rankCaptionTracks(null, 'en'), []);
});

test('extractFromCaptionTracks tries up to 3 ranked tracks and stops immediately on 429 or NETWORK_TIMEOUT', async () => {
  const mkTrack = (id, lang, kind) => ({
    languageCode: lang,
    kind,
    baseUrl: `https://www.youtube.com/api/timedtext?v=kxpbdFMgPJ4&track=${id}`
  });

  // 1. Continues past non-429 HTTP error, empty body, and succeeds on 3rd track (skipping 4th).
  const tracks = [
    mkTrack('t1', 'en'),
    mkTrack('t2', 'en', 'asr'),
    mkTrack('t3', 'fr'),
    mkTrack('t4', 'de')
  ];
  const playerScript = {
    textContent: `ytInitialPlayerResponse = ${JSON.stringify({
      videoDetails: { videoId: 'kxpbdFMgPJ4', title: 'Track Test' },
      captions: { playerCaptionsTracklistRenderer: { captionTracks: tracks } }
    })};`
  };
  const requested = [];

  await withPage({
    documentElement: { lang: 'en-US' },
    querySelectorAll: selector => selector === 'script' ? [playerScript] : [],
    fetch: async url => {
      const s = String(url);
      requested.push(s);
      if (s.includes('track=t1')) return { ok: false, status: 500, text: async () => 'err' };
      if (s.includes('track=t2')) return { ok: true, status: 200, text: async () => '   ' };
      if (s.includes('track=t3')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ events: [{ segs: [{ utf8: 'Third track wins' }] }] })
        };
      }
      throw new Error('should not reach 4th track');
    }
  }, async () => {
    const res = await context.window.__testHooks.extractFromCaptionTracks();
    assert.equal(res.transcript, 'Third track wins');
    assert.equal(res.language, 'fr');
    assert.equal(requested.length, 3);
  });

  // 2. Stops at 3 tracks when all return invalid JSON.
  const invalidCalls = [];
  await withPage({
    documentElement: { lang: 'en' },
    querySelectorAll: selector => selector === 'script' ? [playerScript] : [],
    fetch: async url => {
      invalidCalls.push(String(url));
      return { ok: true, status: 200, text: async () => 'not-json' };
    }
  }, async () => {
    await assert.rejects(
      context.window.__testHooks.extractFromCaptionTracks(),
      /Caption response was not valid JSON/
    );
    assert.equal(invalidCalls.length, 3, 'must cap at 3 ranked tracks');
  });

  // 3. Stops immediately on HTTP 429 without trying remaining tracks.
  const rateLimitCalls = [];
  await withPage({
    documentElement: { lang: 'en' },
    querySelectorAll: selector => selector === 'script' ? [playerScript] : [],
    fetch: async url => {
      rateLimitCalls.push(String(url));
      return { ok: false, status: 429, text: async () => '' };
    }
  }, async () => {
    await assert.rejects(
      context.window.__testHooks.extractFromCaptionTracks(),
      /rate limit.*429/
    );
    assert.equal(rateLimitCalls.length, 1);
  });

  for (const visible of [false, true]) {
    let requests = 0;
    let bodyReads = 0;
    await withPage({
      documentElement: { lang: 'en' },
      innerText: visible ? 'Transcript\nSearch transcript\nVisible cue.\nAll' : '',
      querySelectorAll: selector => selector === 'script' ? [playerScript] : [],
      fetch: async () => {
        requests++;
        return { ok: false, status: 429, text: async () => { bodyReads++; } };
      }
    }, async () => {
      const result = context.window.__testHooks.extractTranscript('kxpbdFMgPJ4');
      if (visible) assert.equal(await result, 'Visible cue.');
      else await assert.rejects(result, { code: 'RATE_LIMITED' });
      assert.equal(requests, 1, 'do not repeat a rate-limited TimedText request');
      assert.equal(bodyReads, 0);
    });
  }

  // 4. Stops immediately on NETWORK_TIMEOUT without trying remaining tracks.
  const timeoutCalls = [];
  await withPage({
    documentElement: { lang: 'en' },
    querySelectorAll: selector => selector === 'script' ? [playerScript] : [],
    fetch: async url => {
      timeoutCalls.push(String(url));
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
  }, async () => {
    await assert.rejects(
      context.window.__testHooks.extractFromCaptionTracks(),
      err => err.code === 'NETWORK_TIMEOUT'
    );
    assert.equal(timeoutCalls.length, 1);
  });
});

test('copyToClipboard fallback uses fixed transparent textarea, preventScroll focus, restores activeElement, and cleans up in finally', async () => {
  const savedCreateElement = context.document.createElement;
  const savedActiveElement = context.document.activeElement;
  const savedGetSelection = context.document.getSelection;
  const savedExecCommand = context.document.execCommand;
  const savedClipboard = context.navigator.clipboard;
  const savedError = console.error;

  const created = [];
  const prevFocusCalls = [];
  const prevActive = {
    focus(opts) { prevFocusCalls.push(opts); }
  };

  let shouldThrowCopy = false;
  context.navigator.clipboard = undefined;
  context.document.activeElement = prevActive;
  context.document.getSelection = () => ({ rangeCount: 0, removeAllRanges() {} });
  context.document.execCommand = () => {
    if (shouldThrowCopy) throw new Error('execCommand boom');
    return true;
  };
  context.document.createElement = tag => {
    const el = {
      tag,
      style: {},
      attrs: {},
      focusCalls: [],
      removed: false,
      setAttribute(k, v) { this.attrs[k] = v; },
      focus(opts) { this.focusCalls.push(opts); },
      select() {},
      remove() { this.removed = true; }
    };
    created.push(el);
    return el;
  };
  console.error = () => {};

  try {
    const okRes = await context.window.__testHooks.copyToClipboard('hello');
    assert.equal(okRes.success, true);
    assert.equal(created.length, 1);
    const ta = created[0];
    assert.equal(ta.style.position, 'fixed');
    assert.equal(ta.style.top, '0');
    assert.equal(ta.style.left, '0');
    assert.equal(ta.style.opacity, '0');
    assert.equal(ta.style.pointerEvents, 'none');
    assert.equal(ta.focusCalls.length, 1);
    assert.equal(ta.focusCalls[0].preventScroll, true);
    assert.equal(ta.removed, true);
    assert.equal(prevFocusCalls.length, 1);
    assert.equal(prevFocusCalls[0].preventScroll, true);

    // Even when execCommand throws, textarea is still removed and focus restored.
    shouldThrowCopy = true;
    const failRes = await context.window.__testHooks.copyToClipboard('hello again');
    assert.equal(failRes.success, false);
    assert.match(failRes.error, /execCommand boom/);
    assert.equal(created[1].removed, true);
    assert.equal(prevFocusCalls.length, 2);
  } finally {
    context.document.createElement = savedCreateElement;
    context.document.activeElement = savedActiveElement;
    context.document.getSelection = savedGetSelection;
    context.document.execCommand = savedExecCommand;
    context.navigator.clipboard = savedClipboard;
    console.error = savedError;
  }
});

test('downloadAsMarkdown removes anchor, delays revokeObjectURL by 15000ms, and catches click errors', () => {
  const savedCreateElement = context.document.createElement;
  const savedCreateObjectURL = context.URL.createObjectURL;
  const savedRevokeObjectURL = context.URL.revokeObjectURL;
  const savedSetTimeout = context.setTimeout;
  const savedError = console.error;

  const revoked = [];
  const timers = [];
  let anchorShouldThrow = false;
  let lastAnchor = null;

  context.URL.createObjectURL = () => 'blob:mock-url';
  context.URL.revokeObjectURL = url => revoked.push(url);
  context.setTimeout = (fn, delay) => {
    timers.push({ fn, delay });
    return timers.length;
  };
  context.document.createElement = () => {
    lastAnchor = {
      style: {},
      removed: false,
      clicked: false,
      click() {
        this.clicked = true;
        if (anchorShouldThrow) throw new Error('download blocked');
      },
      remove() { this.removed = true; }
    };
    return lastAnchor;
  };
  console.error = () => {};

  try {
    const ok = context.window.__testHooks.downloadAsMarkdown('body', 'My Video');
    assert.equal(ok.success, true);
    assert.match(ok.filename, /^YouTube-My-Video-.*\.md$/);
    assert.equal(lastAnchor.clicked, true);
    assert.equal(lastAnchor.removed, true);
    assert.equal(revoked.length, 0, 'blob URL stays alive until delayed timer');
    assert.equal(timers.length, 1);
    assert.equal(timers[0].delay, 15000);
    timers[0].fn();
    assert.deepEqual(revoked, ['blob:mock-url']);

    anchorShouldThrow = true;
    const failed = context.window.__testHooks.downloadAsMarkdown('body', 'My Video');
    assert.equal(failed.success, false);
    assert.equal(failed.error, 'download blocked');
    assert.equal(lastAnchor.removed, true);
    assert.equal(revoked.length, 2, 'blob URL revoked immediately on failure');
  } finally {
    context.document.createElement = savedCreateElement;
    context.URL.createObjectURL = savedCreateObjectURL;
    context.URL.revokeObjectURL = savedRevokeObjectURL;
    context.setTimeout = savedSetTimeout;
    console.error = savedError;
  }
});

test('announceToScreenReader recreates detached announcer and cancels prior pending timer', () => {
  const savedCreateElement = context.document.createElement;
  const savedAppendChild = context.document.body.appendChild;
  const savedSetTimeout = context.setTimeout;
  const savedClearTimeout = context.clearTimeout;

  const created = [];
  const timers = [];
  const cleared = [];

  context.document.createElement = () => {
    const el = {
      attrs: {},
      style: {},
      textContent: '',
      isConnected: false,
      getAttribute(k) { return this.attrs[k] ?? null; },
      setAttribute(k, v) { this.attrs[k] = v; }
    };
    created.push(el);
    return el;
  };
  context.document.body.appendChild = el => { el.isConnected = true; };
  context.setTimeout = (fn, delay) => {
    const id = timers.length + 1;
    timers.push({ id, fn, delay });
    return id;
  };
  context.clearTimeout = id => { cleared.push(id); };

  try {
    context.window.__testHooks.announceToScreenReader('First', 'polite');
    assert.equal(created.length, 1);
    const firstEl = created[0];
    cleared.length = 0;

    // Second announcement while first is still connected reuses element and cancels prior timer.
    context.window.__testHooks.announceToScreenReader('Second', 'assertive');
    assert.equal(created.length, 1);
    assert.deepEqual(cleared, [1]);
    assert.equal(firstEl.getAttribute('aria-live'), 'assertive');
    timers[1].fn();
    assert.equal(firstEl.textContent, 'Second');

    // Detached announcer is recreated on next announcement.
    firstEl.isConnected = false;
    context.window.__testHooks.announceToScreenReader('Third', 'polite');
    assert.equal(created.length, 2);
    assert.equal(created[1].isConnected, true);
    timers[2].fn();
    assert.equal(created[1].textContent, 'Third');
  } finally {
    context.document.createElement = savedCreateElement;
    context.document.body.appendChild = savedAppendChild;
    context.setTimeout = savedSetTimeout;
    context.clearTimeout = savedClearTimeout;
  }
});

test('swallows rejected promises from fire-and-forget chrome.runtime.sendMessage calls', async () => {
  const savedSendMessage = context.chrome.runtime.sendMessage;
  let unhandled = null;
  const onUnhandled = reason => { unhandled = reason; };
  process.on('unhandledRejection', onUnhandled);

  context.chrome.runtime.sendMessage = () => Promise.reject(new Error('Receiving end does not exist'));

  try {
    context.window.__testHooks.sendRuntimeMessage({ type: 'EXTRACTION_SUCCESS', data: {} });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(unhandled, null, 'rejected sendMessage promise must not surface as unhandledRejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    context.chrome.runtime.sendMessage = savedSendMessage;
  }
});

test('handleContentMessage validates payload and sender.id and echoes requestId when busy', async () => {
  const savedId = context.chrome.runtime.id;
  const savedSendMessage = context.chrome.runtime.sendMessage;
  const savedConnect = context.chrome.runtime.connect;
  const savedClipboard = context.navigator.clipboard;
  const sent = [];
  let connected = 0;
  let releaseClipboard;

  context.chrome.runtime.id = 'test-extension';
  context.chrome.runtime.sendMessage = msg => { sent.push(msg); return Promise.resolve({ ok: true }); };
  context.chrome.runtime.connect = () => { connected++; return { postMessage() {}, disconnect() {} }; };
  context.navigator.clipboard = {
    writeText: () => new Promise(resolve => { releaseClipboard = resolve; })
  };

  const panel = transcriptPanel([transcriptSegment('Busy check line.')]);

  try {
    // Reject non-objects and foreign extension senders.
    context.window.__testHooks.handleContentMessage(null, { id: 'test-extension' });
    context.window.__testHooks.handleContentMessage('START_EXTRACTION', { id: 'test-extension' });
    context.window.__testHooks.handleContentMessage({ type: 'START_EXTRACTION', requestId: 7 }, { id: 'foreign-extension' });
    assert.equal(connected, 0);
    assert.equal(sent.length, 0);

    // Valid sender starts extraction; concurrent START_EXTRACTION echoes requestId with ALREADY_RUNNING.
    await withPage({
      title: 'Busy Test - YouTube',
      querySelector: selector => selector.includes('engagement-panel') || selector.includes('transcript-segment') ? panel : null
    }, async () => {
      context.window.__testHooks.handleContentMessage(
        { type: 'START_EXTRACTION', mode: 'clipboard', requestId: 10 },
        { id: 'test-extension' }
      );
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(connected, 1);
      context.window.__testHooks.handleContentMessage(
        { type: 'START_EXTRACTION', mode: 'clipboard', requestId: 11 },
        null
      );
      assert.equal(sent.length, 1);
      assert.equal(sent[0].type, 'EXTRACTION_ERROR');
      assert.equal(sent[0].error.code, 'ALREADY_RUNNING');
      assert.equal(sent[0].requestId, 11);

      releaseClipboard();
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(sent.length, 2);
      assert.equal(sent[1].type, 'EXTRACTION_SUCCESS');
      assert.equal(sent[1].requestId, 10);
    });
  } finally {
    context.chrome.runtime.id = savedId;
    context.chrome.runtime.sendMessage = savedSendMessage;
    context.chrome.runtime.connect = savedConnect;
    context.navigator.clipboard = savedClipboard;
  }
});

test('performExtraction echoes requestId and awaits sendRuntimeMessage ack before disconnecting keepalive port', async () => {
  const savedConnect = context.chrome.runtime.connect;
  const savedSendMessage = context.chrome.runtime.sendMessage;
  const savedClipboard = context.navigator.clipboard;
  const savedError = console.error;

  const events = [];
  const sent = [];

  context.chrome.runtime.connect = () => ({
    postMessage() {},
    disconnect() { events.push('port:disconnect'); }
  });
  context.chrome.runtime.sendMessage = msg => {
    sent.push(msg);
    events.push(`send:${msg.type}`);
    return new Promise(resolve => {
      setTimeout(() => {
        events.push(`ack:${msg.type}`);
        resolve({ ok: true });
      }, 15);
    });
  };
  context.navigator.clipboard = { writeText: async () => {} };
  console.error = () => {};

  const panel = transcriptPanel([transcriptSegment('Ordered ack line.')]);

  try {
    // 1. Success path: send -> ack -> port:disconnect, echoing requestId.
    await withPage({
      title: 'Ack Test Video - YouTube',
      querySelector: selector => selector.includes('engagement-panel') || selector.includes('transcript-segment') ? panel : null
    }, async () => {
      await context.window.__testHooks.performExtraction('clipboard', null, 42);
    });
    assert.deepEqual(events, ['send:EXTRACTION_SUCCESS', 'ack:EXTRACTION_SUCCESS', 'port:disconnect']);
    assert.equal(sent[0].requestId, 42);

    // 2. Error path: send -> ack -> port:disconnect, echoing requestId.
    events.length = 0;
    sent.length = 0;
    await withPage({
      title: 'Missing Transcript Video - YouTube',
      querySelector: () => null,
      querySelectorAll: () => [],
      documentElement: { lang: 'en' },
      innerText: '',
      fetch: async () => ({ ok: false, status: 404, text: async () => '' })
    }, async () => {
      await context.window.__testHooks.performExtraction('clipboard', null, 43);
    });
    assert.deepEqual(events, ['send:EXTRACTION_ERROR', 'ack:EXTRACTION_ERROR', 'port:disconnect']);
    assert.equal(sent[0].requestId, 43);
    assert.equal(sent[0].error.noCaptions, undefined, 'missing player data permits a retry');
    for (const transcriptParams of [null, 'fixture']) {
      const snapshot = { videoId: 'kxpbdFMgPJ4', title: 'Test', captionTracks: [], transcriptParams };
      await withPage({
        documentElement: { lang: 'en' },
        fetch: async () => ({ ok: false, status: 404 })
      }, async () => {
        await context.window.__testHooks.performExtraction('clipboard', snapshot, 44);
      });
      assert.equal(sent.at(-1).error.code, 'NO_TRANSCRIPT');
      assert.equal(Boolean(sent.at(-1).error.noCaptions), !transcriptParams);
    }
  } finally {
    context.chrome.runtime.connect = savedConnect;
    context.chrome.runtime.sendMessage = savedSendMessage;
    context.navigator.clipboard = savedClipboard;
    console.error = savedError;
  }
});

test('performExtraction aborts with VIDEO_CHANGED without writing file on mid-extraction SPA navigation', async () => {
  const savedHref = context.window.location.href;
  const savedConnect = context.chrome.runtime.connect;
  const savedSendMessage = context.chrome.runtime.sendMessage;
  const savedCreateObjectURL = context.URL.createObjectURL;
  const savedError = console.error;

  const sent = [];
  let blobUrlCalls = 0;
  let fetchCalls = 0;

  context.chrome.runtime.connect = () => ({ postMessage() {}, disconnect() {} });
  context.chrome.runtime.sendMessage = msg => {
    sent.push(msg);
    return Promise.resolve({ ok: true });
  };
  context.URL.createObjectURL = () => {
    blobUrlCalls++;
    return 'blob:should-not-create';
  };
  console.error = () => {};

  try {
    // The page changed between injection and receipt of START_EXTRACTION.
    await context.window.__testHooks.performExtraction('markdown', null, 76, 'dQw4w9WgXcQ');
    assert.equal(sent[0].error.code, 'VIDEO_CHANGED');
    assert.equal(sent[0].requestId, 76);
    sent.length = 0;

    // 1. SPA navigation happens while extractFromDOM reads rows -> aborts with VIDEO_CHANGED and skips data fallbacks/download.
    const rows = [transcriptSegment('Video A line.')];
    const navigatingPanel = {
      scrollTop: 0,
      clientHeight: 300,
      scrollHeight: 300,
      contains: () => true,
      getAttribute: () => 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED',
      querySelector: () => rows[0],
      querySelectorAll: () => {
        context.window.location.href = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
        return rows;
      }
    };

    await withPage({
      title: 'Video A - YouTube',
      querySelector: selector => selector.includes('PAmodern_transcript_view') ? navigatingPanel : null,
      fetch: async () => {
        fetchCalls++;
        return { ok: true, status: 200, text: async () => '' };
      }
    }, async () => {
      await context.window.__testHooks.performExtraction('markdown', null, 77);
    });

    assert.equal(fetchCalls, 0, 'must not fall back to data methods after mid-DOM video change');
    assert.equal(blobUrlCalls, 0, 'must not write markdown file after mid-DOM video change');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'EXTRACTION_ERROR');
    assert.equal(sent[0].error.code, 'VIDEO_CHANGED');
    assert.equal(sent[0].requestId, 77);

    // 2. SPA navigation happens during caption fetch -> aborts with VIDEO_CHANGED before formatting/writing file.
    context.window.location.href = savedHref;
    sent.length = 0;
    const playerScript = {
      textContent: `ytInitialPlayerResponse = ${JSON.stringify({
        videoDetails: { videoId: 'kxpbdFMgPJ4', title: 'Video A' },
        captions: {
          playerCaptionsTracklistRenderer: {
            captionTracks: [{
              baseUrl: 'https://www.youtube.com/api/timedtext?v=kxpbdFMgPJ4&lang=en',
              languageCode: 'en'
            }]
          }
        }
      })};`
    };

    await withPage({
      title: 'Video A - YouTube',
      documentElement: { lang: 'en' },
      querySelector: () => null,
      querySelectorAll: selector => selector === 'script' ? [playerScript] : [],
      fetch: async () => {
        context.window.location.href = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ events: [{ segs: [{ utf8: 'Caption line' }] }] })
        };
      }
    }, async () => {
      await context.window.__testHooks.performExtraction('markdown', null, 78);
    });

    assert.equal(blobUrlCalls, 0, 'must not write markdown file after mid-fetch video change');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'EXTRACTION_ERROR');
    assert.equal(sent[0].error.code, 'VIDEO_CHANGED');
    assert.equal(sent[0].requestId, 78);
  } finally {
    context.window.location.href = savedHref;
    context.chrome.runtime.connect = savedConnect;
    context.chrome.runtime.sendMessage = savedSendMessage;
    context.URL.createObjectURL = savedCreateObjectURL;
    console.error = savedError;
  }
});

test('extractTranscript prefers complete caption fallback over truncated DOM and falls back to partial DOM when unavailable', async () => {
  const makeTruncatedPanel = () => {
    const panel = {
      _scrollTop: 0,
      get scrollTop() { return this._scrollTop; },
      set scrollTop(v) { this._scrollTop = Math.max(0, Math.min(this.scrollHeight - this.clientHeight, v)); },
      clientHeight: 100,
      scrollHeight: 100000,
      contains: () => true,
      getAttribute: () => 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED',
      currentRow() {
        const idx = Math.floor(this._scrollTop / 85);
        return {
          getAttribute: () => String(idx * 1000),
          querySelector: selector => ({ textContent: selector.includes('segment-text') ? `DOM line ${idx}` : `0:${idx}` })
        };
      },
      querySelector: () => panel.currentRow(),
      querySelectorAll: () => [panel.currentRow()]
    };
    return panel;
  };

  const playerScript = {
    textContent: `ytInitialPlayerResponse = ${JSON.stringify({
      videoDetails: { videoId: 'kxpbdFMgPJ4', title: 'Long Video' },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [{
            baseUrl: 'https://www.youtube.com/api/timedtext?v=kxpbdFMgPJ4&lang=en',
            languageCode: 'en'
          }]
        }
      }
    })};`
  };

  // 1. Complete caption fallback wins over truncated DOM capture.
  await withPage({
    immediateTimers: true,
    documentElement: { lang: 'en' },
    querySelectorAll: selector => selector === 'script' ? [playerScript]
      : selector.includes('PAmodern_transcript_view') ? [makeTruncatedPanel()] : [],
    fetch: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ events: [{ segs: [{ utf8: 'Complete caption transcript' }] }] })
    })
  }, async () => {
    const transcript = await context.window.__testHooks.extractTranscript('kxpbdFMgPJ4');
    assert.equal(transcript, 'Complete caption transcript');
  });

  // 2. When all data fallbacks fail, falls back to the truncated DOM capture rather than visibleText or null.
  await withPage({
    immediateTimers: true,
    documentElement: { lang: 'en' },
    innerText: 'Transcript\nSearch transcript\nTiny visible snippet.\nAll',
    querySelectorAll: selector => selector === 'script' ? [playerScript]
      : selector.includes('PAmodern_transcript_view') ? [makeTruncatedPanel()] : [],
    fetch: async () => ({ ok: false, status: 404, text: async () => '' })
  }, async () => {
    const transcript = await context.window.__testHooks.extractTranscript('kxpbdFMgPJ4');
    const lines = transcript.split('\n');
    assert.equal(lines.length, 201);
    assert.equal(lines[0], 'DOM line 0');
    assert.equal(lines[200], 'DOM line 200');
  });

  // 3. Network timeout on data fallbacks still returns the truncated DOM capture.
  await withPage({
    immediateTimers: true,
    documentElement: { lang: 'en' },
    querySelectorAll: selector => selector === 'script' ? [playerScript]
      : selector.includes('PAmodern_transcript_view') ? [makeTruncatedPanel()] : [],
    fetch: async () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    }
  }, async () => {
    const transcript = await context.window.__testHooks.extractTranscript('kxpbdFMgPJ4');
    assert.equal(transcript.split('\n').length, 201);
  });
});

test('extractFromDOM closes opened panel when waitForElement times out', async () => {
  const panel = {
    visibility: 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN',
    scrollTop: 0,
    clientHeight: 300,
    scrollHeight: 300,
    contains: () => true,
    getAttribute(name) {
      return name === 'visibility' ? this.visibility : name === 'target-id' ? 'PAmodern_transcript_view' : null;
    },
    querySelector: () => null,
    querySelectorAll: selector => selector.includes('button') ? [closeBtn] : []
  };
  const closeBtn = {
    clicks: 0,
    getAttribute: name => name === 'aria-label' ? 'Close' : null,
    getClientRects: () => panel.visibility === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED' ? [1] : [],
    click() {
      this.clicks++;
      panel.visibility = 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN';
    }
  };
  const showBtn = {
    clicks: 0,
    getAttribute: name => name === 'aria-label' ? 'Show transcript' : null,
    getClientRects: () => [1],
    click() {
      this.clicks++;
      panel.visibility = 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';
    }
  };

  class FakeMutationObserver {
    observe() {}
    disconnect() {}
  }

  await withPage({
    immediateTimers: true,
    MutationObserver: FakeMutationObserver,
    querySelector: selector => {
      if (selector === '#panels') return { id: 'panels' };
      if (selector.includes('PAmodern_transcript_view')) return panel;
      if (selector === 'ytd-video-description-transcript-section-renderer button') return showBtn;
      return null;
    },
    querySelectorAll: selector => {
      if (selector.includes('PAmodern_transcript_view')) return [panel];
      return [];
    }
  }, async () => {
    await assert.rejects(
      context.window.__testHooks.extractFromDOM('kxpbdFMgPJ4'),
      /not found after 5000ms/
    );
  });

  assert.equal(showBtn.clicks, 1);
  assert.equal(closeBtn.clicks, 1, 'panel opened before waitForElement timeout must be closed in finally');
  assert.equal(panel.visibility, 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN');
});

test('fully rendered rows avoid scroll steps, but stalled virtual rows mark the transcript incomplete', async () => {
  for (const complete of [true, false]) {
    const row = transcriptSegment('Mounted cue');
    row.getBoundingClientRect = () => ({ bottom: complete ? 1020 : 80 });
    const panel = transcriptPanel([row]);
    panel.scrollHeight = 1000;
    panel.getBoundingClientRect = () => ({ top: 20 });
    let waits = 0;
    await withPage({
      querySelectorAll: selector => selector.includes('PAmodern_transcript_view') ? [panel] : [],
      querySelector: () => assert.fail('redundant querySelector'),
      setTimeout: callback => { waits++; callback(); return 0; }
    }, async () => {
      const result = await context.window.__testHooks.extractFromDOM();
      assert.equal(result.truncated, !complete);
      assert.equal(waits, complete ? 0 : 2);
      assert.equal(panel.scrollTop, 0);
    });
  }
});
