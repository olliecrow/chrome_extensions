export function extractPageContent(
  rootDocument = document,
  pageUrl = rootDocument.location?.href || ''
) {
  const SKIP_TAGS = new Set([
    'SCRIPT',
    'STYLE',
    'NOSCRIPT',
    'TEMPLATE',
    'SVG',
    'IFRAME',
    'OBJECT',
    'EMBED',
  ]);

  const BLOCK_TAGS = new Set([
    'P',
    'DIV',
    'SECTION',
    'ARTICLE',
    'HEADER',
    'FOOTER',
    'MAIN',
    'ASIDE',
    'NAV',
    'FIGURE',
    'FIGCAPTION',
    'DL',
    'DT',
    'DD',
    'ADDRESS',
    'DETAILS',
    'SUMMARY',
  ]);

  function absoluteHttpUrl(href, baseUrl) {
    if (!href) {
      return '';
    }
    try {
      const absolute = new URL(href, baseUrl || undefined);
      if (!['http:', 'https:'].includes(absolute.protocol)) {
        return '';
      }
      absolute.username = '';
      absolute.password = '';
      return absolute.href;
    } catch {
      return '';
    }
  }

  function escapeLinkLabel(text) {
    return text.replace(/\\/g, '\\\\').replace(/[[\]]/g, '\\$&');
  }

  function encodeLinkDestination(url) {
    return url
      .replace(/\\/g, '%5C')
      .replace(/</g, '%3C')
      .replace(/>/g, '%3E')
      .replace(/\s/g, '%20');
  }

  function isSkippedElement(node) {
    if (!node || node.nodeType !== 1) {
      return false;
    }
    const tag = node.tagName ? node.tagName.toUpperCase() : '';
    if (SKIP_TAGS.has(tag)) {
      return true;
    }
    if (node.hasAttribute?.('hidden')) {
      return true;
    }
    const ariaHidden = node.getAttribute?.('aria-hidden');
    return typeof ariaHidden === 'string' && ariaHidden.trim().toLowerCase() === 'true';
  }

  function longestBacktickRun(text) {
    let max = 0;
    for (const match of text.matchAll(/`+/g)) {
      if (match[0].length > max) {
        max = match[0].length;
      }
    }
    return max;
  }

  function wrapInline(raw, marker) {
    const trimmed = raw.trim();
    if (!trimmed) {
      return '';
    }
    const lead = /^\s/.test(raw) ? ' ' : '';
    const trail = /\s$/.test(raw) ? ' ' : '';
    return `${lead}${marker}${trimmed}${marker}${trail}`;
  }

  function extractPreText(node) {
    if (!node) {
      return '';
    }
    if (node.nodeType === 3) {
      return node.nodeValue || '';
    }
    if (node.nodeType === 1) {
      if (isSkippedElement(node)) {
        return '';
      }
      if (node.tagName.toUpperCase() === 'BR') {
        return '\n';
      }
    }
    let out = '';
    for (const child of node.childNodes || []) {
      out += extractPreText(child);
    }
    return out;
  }

  function detectCodeLanguage(preNode) {
    const codeChild = preNode.querySelector?.('code');
    const sources = [
      codeChild?.getAttribute?.('class') || '',
      preNode.getAttribute?.('class') || '',
    ];
    for (const cls of sources) {
      const match = /\b(?:language|lang)-([a-z0-9_+#.-]+)/i.exec(cls);
      if (match) {
        return match[1];
      }
    }
    return '';
  }

  function cleanupMarkdown(markdown) {
    const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let fenceLen = 0;
    let blankRun = 0;

    for (const rawLine of lines) {
      if (fenceLen === 0) {
        const open = /^(`{3,})/.exec(rawLine);
        if (open) {
          fenceLen = open[1].length;
          blankRun = 0;
          out.push(rawLine);
          continue;
        }
        const trimmed = rawLine.replace(/[ \t]+$/g, '');
        if (trimmed === '') {
          blankRun += 1;
          if (blankRun <= 1 && out.length > 0) {
            out.push('');
          }
        } else {
          blankRun = 0;
          out.push(trimmed);
        }
      } else {
        out.push(rawLine);
        const close = /^(`{3,})\s*$/.exec(rawLine);
        if (close && close[1].length >= fenceLen) {
          fenceLen = 0;
          blankRun = 0;
        }
      }
    }

    while (out.length > 0 && out[out.length - 1] === '') {
      out.pop();
    }
    return out.join('\n');
  }

  function serializeChildren(node, baseUrl, ctx) {
    let out = '';
    for (const child of node.childNodes || []) {
      let part = serializeNode(child, baseUrl, ctx);
      if (!part) {
        continue;
      }
      if (child.nodeType === 3) {
        if ((!out && !ctx.preserveLeading) || out.endsWith('\n')) {
          part = part.replace(/^[ \t]+/, '');
        } else if (out.endsWith(' ') && part.startsWith(' ')) {
          part = part.replace(/^ +/, '');
        }
      } else if (out.endsWith(' ') && part.startsWith(' ')) {
        part = part.replace(/^ +/, '');
      }
      out += part;
    }
    return out;
  }

  function serializeListItem(liNode, marker, indent, baseUrl, ctx) {
    const inlineParts = [];
    const nestedLists = [];
    let currentInline = '';

    const flushInline = () => {
      const cleaned = cleanupMarkdown(currentInline).trim();
      if (cleaned) {
        inlineParts.push(cleaned);
      }
      currentInline = '';
    };

    for (const child of liNode.childNodes || []) {
      if (child.nodeType === 1 && !isSkippedElement(child)) {
        const childTag = child.tagName.toUpperCase();
        if (childTag === 'UL' || childTag === 'OL') {
          flushInline();
          const nested = serializeList(child, baseUrl, {
            ...ctx,
            listDepth: ctx.listDepth + 1,
          });
          if (nested) {
            nestedLists.push(nested);
          }
          continue;
        }
      }
      let part = serializeNode(child, baseUrl, ctx);
      if (!part) {
        continue;
      }
      if (child.nodeType === 3) {
        if (!currentInline || currentInline.endsWith('\n')) {
          part = part.replace(/^[ \t]+/, '');
        } else if (currentInline.endsWith(' ') && part.startsWith(' ')) {
          part = part.replace(/^ +/, '');
        }
      } else if (currentInline.endsWith(' ') && part.startsWith(' ')) {
        part = part.replace(/^ +/, '');
      }
      currentInline += part;
    }
    flushInline();

    const text = inlineParts.join('\n');
    const lines = [];
    if (text) {
      const contIndent = indent + ' '.repeat(marker.length);
      const textLines = text.split('\n');
      lines.push(`${indent}${marker}${textLines[0]}`);
      for (let i = 1; i < textLines.length; i += 1) {
        lines.push(textLines[i] ? `${contIndent}${textLines[i]}` : '');
      }
    }
    for (const nested of nestedLists) {
      lines.push(nested);
    }
    return lines.join('\n');
  }

  function serializeList(listNode, baseUrl, ctx) {
    const tag = listNode.tagName.toUpperCase();
    const isOrdered = tag === 'OL';
    const startAttr = isOrdered ? Number.parseInt(listNode.getAttribute('start') || '1', 10) : 1;
    let index = Number.isFinite(startAttr) && startAttr > 0 ? startAttr : 1;
    const indent = '  '.repeat(ctx.listDepth);
    const items = [];

    for (const child of listNode.childNodes || []) {
      if (child.nodeType !== 1 || isSkippedElement(child)) {
        continue;
      }
      if (child.tagName.toUpperCase() !== 'LI') {
        continue;
      }
      const marker = isOrdered ? `${index}. ` : '- ';
      const rendered = serializeListItem(child, marker, indent, baseUrl, ctx);
      if (rendered) {
        items.push(rendered);
        index += 1;
      }
    }

    if (items.length === 0) {
      return '';
    }
    const body = items.join('\n');
    return ctx.listDepth === 0 ? `\n\n${body}\n\n` : body;
  }

  function collectTableRows(tableNode) {
    const trNodes = [];
    for (const child of tableNode.childNodes || []) {
      if (child.nodeType !== 1 || isSkippedElement(child)) {
        continue;
      }
      const tag = child.tagName.toUpperCase();
      if (tag === 'TR') {
        trNodes.push(child);
      } else if (tag === 'THEAD' || tag === 'TBODY' || tag === 'TFOOT') {
        for (const row of child.childNodes || []) {
          if (row.nodeType === 1 && !isSkippedElement(row) && row.tagName.toUpperCase() === 'TR') {
            trNodes.push(row);
          }
        }
      }
    }
    return trNodes;
  }

  function serializeTableAsBlocks(tableNode, baseUrl, ctx) {
    const blocks = [];
    for (const row of collectTableRows(tableNode)) {
      for (const cell of row.childNodes || []) {
        if (cell.nodeType !== 1 || isSkippedElement(cell)) {
          continue;
        }
        const tag = cell.tagName.toUpperCase();
        if (tag !== 'TD' && tag !== 'TH') {
          continue;
        }
        const content = cleanupMarkdown(serializeChildren(cell, baseUrl, ctx));
        if (content) {
          blocks.push(content);
        }
      }
    }
    return blocks.length > 0 ? `\n\n${blocks.join('\n\n')}\n\n` : '';
  }

  function serializeTable(tableNode, baseUrl, ctx) {
    if (tableNode.querySelector?.('table')) {
      return serializeTableAsBlocks(tableNode, baseUrl, ctx);
    }

    const trNodes = collectTableRows(tableNode);
    const rows = [];
    let hasTh = false;

    for (const tr of trNodes) {
      const cells = [];
      for (const cell of tr.childNodes || []) {
        if (cell.nodeType !== 1 || isSkippedElement(cell)) {
          continue;
        }
        const tag = cell.tagName.toUpperCase();
        if (tag !== 'TD' && tag !== 'TH') {
          continue;
        }
        if (tag === 'TH') {
          hasTh = true;
        }
        const text = cleanupMarkdown(serializeChildren(cell, baseUrl, ctx))
          .replace(/\s*\n+\s*/g, ' ')
          .replace(/\|/g, '\\|')
          .trim();
        cells.push(text);
      }
      if (cells.length > 0) {
        rows.push(cells);
      }
    }

    if (rows.length === 0) {
      return '';
    }

    const colCount = Math.max(...rows.map((row) => row.length));
    for (const row of rows) {
      while (row.length < colCount) {
        row.push('');
      }
    }

    let emptyCells = 0;
    const totalCells = rows.length * colCount;
    for (const row of rows) {
      for (const cell of row) {
        if (!cell) {
          emptyCells += 1;
        }
      }
    }
    if (emptyCells === totalCells) {
      return '';
    }

    const headerAllEmpty = rows[0].every((cell) => !cell);
    const anyRowAllEmpty = rows.some((row) => row.every((cell) => !cell));
    const isLayout =
      headerAllEmpty ||
      anyRowAllEmpty ||
      (!hasTh && (colCount < 2 || rows.length < 2 || emptyCells * 2 >= totalCells));

    if (isLayout) {
      return serializeTableAsBlocks(tableNode, baseUrl, ctx);
    }

    const formatRow = (cells) => `| ${cells.join(' | ')} |`;
    const header = formatRow(rows[0]);
    const separator = `| ${rows[0].map(() => '---').join(' | ')} |`;
    const body = rows.slice(1).map(formatRow);
    return `\n\n${[header, separator, ...body].join('\n')}\n\n`;
  }

  function serializeNode(node, baseUrl, ctx = { listDepth: 0 }) {
    if (!node) {
      return '';
    }

    if (node.nodeType === 3) {
      return (node.nodeValue || '').replace(/[\t\r\n ]+/g, ' ');
    }

    if (node.nodeType === 11 || node.nodeType === 9) {
      return serializeChildren(node, baseUrl, ctx);
    }

    if (node.nodeType !== 1 || isSkippedElement(node)) {
      return '';
    }

    const tag = node.tagName.toUpperCase();

    if (/^H[1-6]$/.test(tag)) {
      const level = Math.min(6, Number(tag[1]) + 1);
      const heading = cleanupMarkdown(serializeChildren(node, baseUrl, ctx))
        .replace(/\s*\n+\s*/g, ' ')
        .trim();
      return heading ? `\n\n${'#'.repeat(level)} ${heading}\n\n` : '';
    }

    if (tag === 'PRE') {
      const raw = extractPreText(node)
        .replace(/\r\n?/g, '\n')
        .replace(/^\n+|\n+$/g, '');
      if (!raw.trim()) {
        return '';
      }
      const lang = detectCodeLanguage(node);
      const fence = '`'.repeat(Math.max(3, longestBacktickRun(raw) + 1));
      return `\n\n${fence}${lang}\n${raw}\n${fence}\n\n`;
    }

    if (tag === 'CODE') {
      const code = (node.textContent || '').replace(/\r?\n/g, ' ');
      if (!code) {
        return '';
      }
      const delim = '`'.repeat(longestBacktickRun(code) + 1);
      const pad = code.startsWith('`') || code.endsWith('`') ? ' ' : '';
      return `${delim}${pad}${code}${pad}${delim}`;
    }

    if (tag === 'UL' || tag === 'OL') {
      return serializeList(node, baseUrl, ctx);
    }

    if (tag === 'LI') {
      return `${serializeListItem(node, '- ', '  '.repeat(ctx.listDepth), baseUrl, ctx)}\n`;
    }

    if (tag === 'TABLE') {
      return serializeTable(node, baseUrl, ctx);
    }

    if (tag === 'BLOCKQUOTE') {
      const inner = cleanupMarkdown(serializeChildren(node, baseUrl, ctx));
      if (!inner) {
        return '';
      }
      const quoted = inner
        .split('\n')
        .map((line) => (line ? `> ${line}` : '>'))
        .join('\n');
      return `\n\n${quoted}\n\n`;
    }

    if (tag === 'A') {
      const href = node.getAttribute('href');
      const rawInner = serializeChildren(node, baseUrl, { ...ctx, preserveLeading: true });
      const lead = /^\s/.test(rawInner) ? ' ' : '';
      const trail = /\s$/.test(rawInner) ? ' ' : '';
      const label = cleanupMarkdown(rawInner)
        .replace(/\s*\n+\s*/g, ' ')
        .trim();
      const resolved = href ? absoluteHttpUrl(href, baseUrl) : '';
      if (!resolved) {
        return label ? `${lead}${label}${trail}` : '';
      }
      if (!label) {
        return '';
      }
      if (label === resolved) {
        return `${lead}${resolved}${trail}`;
      }
      return `${lead}[${escapeLinkLabel(label)}](<${encodeLinkDestination(resolved)}>)${trail}`;
    }

    if (tag === 'STRONG' || tag === 'B') {
      return wrapInline(serializeChildren(node, baseUrl, { ...ctx, preserveLeading: true }), '**');
    }

    if (tag === 'EM' || tag === 'I') {
      return wrapInline(serializeChildren(node, baseUrl, { ...ctx, preserveLeading: true }), '*');
    }

    if (tag === 'BR') {
      return '\n';
    }

    if (tag === 'HR') {
      return '\n\n---\n\n';
    }

    if (BLOCK_TAGS.has(tag)) {
      const inner = serializeChildren(node, baseUrl, { ...ctx, preserveLeading: false }).trim();
      return inner ? `\n\n${inner}\n\n` : '';
    }

    return serializeChildren(node, baseUrl, ctx);
  }

  function serializeRoot(node, baseUrl) {
    return cleanupMarkdown(serializeNode(node, baseUrl, { listDepth: 0 }));
  }

  // Resolve links like the browser does: against the first <base href>,
  // which resolves against the page URL. A parsed copy has no page URL of
  // its own, so anchor.href would be wrong there.
  let baseUrl = pageUrl;
  const baseHref = rootDocument.querySelector('base[href]')?.getAttribute('href');
  if (baseHref) {
    try {
      baseUrl = new URL(baseHref, pageUrl || undefined).href;
    } catch {
      // An invalid base leaves the page URL in place.
    }
  }

  const response = {
    url: pageUrl,
    title: rootDocument.title || pageUrl,
    content: '',
    links: [],
  };

  try {
    const Reader = typeof window === 'undefined' ? undefined : window.Readability;
    if (Reader) {
      const docClone = rootDocument.cloneNode(true);
      if (baseUrl && typeof docClone.createElement === 'function') {
        const existingBase = docClone.querySelector?.('base[href]');
        if (existingBase) {
          existingBase.setAttribute('href', baseUrl);
        } else {
          const baseEl = docClone.createElement('base');
          baseEl.setAttribute('href', baseUrl);
          const target = docClone.head || docClone.documentElement;
          if (target) {
            target.insertBefore(baseEl, target.firstChild);
          }
        }
      }
      const parsed = new Reader(docClone).parse();
      if (parsed) {
        let markdown = '';
        if (parsed.content) {
          const template = rootDocument.createElement('template');
          template.innerHTML = parsed.content;
          markdown = serializeRoot(template.content, baseUrl);
        }
        const extracted = markdown || parsed.textContent?.trim() || '';
        if (extracted) {
          response.content = extracted;
          response.title = parsed.title || response.title;
        }
      }
    }
  } catch (error) {
    console.warn('Readability extraction failed:', error.message);
  }

  if (!response.content || response.content.length < 100) {
    const candidates = ['article', 'main', '[role="main"]', '.content', '.post'];
    for (const selector of candidates) {
      const element = rootDocument.querySelector(selector);
      if (!element) {
        continue;
      }
      const serialized = serializeRoot(element, baseUrl);
      const text = serialized || element.innerText?.trim() || element.textContent?.trim() || '';
      if (text.length > 200) {
        response.content = text;
        break;
      }
    }
  }

  if (!response.content && rootDocument.body) {
    const serialized = serializeRoot(rootDocument.body, baseUrl);
    response.content =
      serialized ||
      rootDocument.body.innerText?.trim() ||
      rootDocument.body.textContent?.trim() ||
      '';
  }

  response.links = Array.from(rootDocument.querySelectorAll('a[href]'))
    .map((anchor) => absoluteHttpUrl(anchor.getAttribute('href'), baseUrl))
    .filter(Boolean);

  return response;
}
