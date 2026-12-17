import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { extractPageContent } from '../src/shared/extractor.js';

function createDoc(bodyHtml, { url = 'https://example.com/page', headHtml = '' } = {}) {
  const dom = new JSDOM(
    `<!doctype html><html><head><title>Doc Title</title>${headHtml}</head><body>${bodyHtml}</body></html>`,
    { url }
  );
  return dom;
}

describe('extractPageContent Markdown conversion', () => {
  test('never falls back to hidden text, even inside code or a hidden ancestor', () => {
    const dom = createDoc(
      `<div hidden><article>${'secret '.repeat(
        100
      )}</article></div><code><span aria-hidden="true">private</span></code>`
    );
    const doc = dom.window.document;
    doc.title = '';
    const result = extractPageContent(doc, 'https://reader:pass@example.com/page');
    assert.equal(result.content, '');
    assert.equal(result.title, 'https://example.com/page');
    assert.equal(result.url, result.title);
  });

  test('passes resolved links through the Reader DOM without reparsing or collecting crawl links', () => {
    const dom = createDoc('<main><a href="guide">Read</a></main>', {
      url: 'chrome-extension://test/offscreen.html',
    });
    globalThis.window = dom.window;
    try {
      dom.window.Readability = class {
        constructor(doc, { serializer }) {
          this.content = serializer(doc.querySelector('main'));
        }
        parse() {
          return {
            title: this.content.querySelector('a').getAttribute('href'),
            content: this.content,
          };
        }
      };
      const result = extractPageContent(
        dom.window.document,
        'https://example.com/docs/page',
        false
      );
      assert.equal(result.title, 'https://example.com/docs/guide');
      assert.equal(result.content, '[Read](<https://example.com/docs/guide>)');
      assert.deepEqual(result.links, []);
    } finally {
      delete globalThis.window;
    }
  });

  test('demotes headings H1-H6 under page title', () => {
    const dom = createDoc(
      '<article><h1>One</h1><h2>Two</h2><h3>Three</h3><h4>Four</h4><h5>Five</h5><h6>Six</h6></article>'
    );
    const result = extractPageContent(dom.window.document, 'https://example.com/page');

    assert.equal(
      result.content,
      ['## One', '### Two', '#### Three', '##### Four', '###### Five', '###### Six'].join('\n\n')
    );
  });

  test('renders fenced code blocks with detected language and safe fence lengths', () => {
    const dom = createDoc(`
      <article>
        <pre><code class="language-js">function hi() {\n  return 1;\n}</code></pre>
        <pre class="lang-md">Use \`\`\` fenced blocks\n  with indentation</pre>
      </article>
    `);
    const result = extractPageContent(dom.window.document, 'https://example.com/page');

    assert.ok(result.content.includes('```js\nfunction hi() {\n  return 1;\n}\n```'));
    assert.ok(result.content.includes('````md\nUse ``` fenced blocks\n  with indentation\n````'));
  });

  test('renders inline code with extended delimiters and backtick edge padding', () => {
    const dom = createDoc(
      '<article><p>Run <code>npm test</code>, use <code>a ` b</code>, and edge <code>`tick`</code>.</p></article>'
    );
    const result = extractPageContent(dom.window.document, 'https://example.com/page');

    assert.equal(result.content, 'Run `npm test`, use ``a ` b``, and edge `` `tick` ``.');
  });

  test('renders unordered, ordered, and nested lists with 2-space indentation', () => {
    const dom = createDoc(`
      <article>
        <ul>
          <li>First
            <ul>
              <li>Nested A</li>
              <li>Nested B
                <ol start="3">
                  <li>Deep Three</li>
                  <li>Deep Four</li>
                </ol>
              </li>
            </ul>
          </li>
          <li>Second</li>
        </ul>
      </article>
    `);
    const result = extractPageContent(dom.window.document, 'https://example.com/page');

    assert.equal(
      result.content,
      [
        '- First',
        '  - Nested A',
        '  - Nested B',
        '    3. Deep Three',
        '    4. Deep Four',
        '- Second',
      ].join('\n')
    );
  });

  test('renders GFM pipe tables escaping pipes and collapsing cell newlines', () => {
    const dom = createDoc(`
      <article>
        <table>
          <thead><tr><th>Key | Name</th><th>Notes</th></tr></thead>
          <tbody>
            <tr><td>alpha</td><td>line one<br>line two</td></tr>
            <tr><td>beta</td><td>a | b</td></tr>
          </tbody>
        </table>
      </article>
    `);
    const result = extractPageContent(dom.window.document, 'https://example.com/page');

    assert.equal(
      result.content,
      [
        '| Key \\| Name | Notes |',
        '| --- | --- |',
        '| alpha | line one line two |',
        '| beta | a \\| b |',
      ].join('\n')
    );
  });

  test('falls back to block text for layout tables with nested tables or empty cells', () => {
    const nestedDom = createDoc(`
      <article>
        <table>
          <tr>
            <td>Outer intro</td>
            <td><table><tr><td>Inner cell</td></tr></table></td>
          </tr>
        </table>
      </article>
    `);
    const nested = extractPageContent(nestedDom.window.document, 'https://example.com/page');
    assert.equal(nested.content.includes('| --- |'), false);
    assert.ok(nested.content.includes('Outer intro'));
    assert.ok(nested.content.includes('Inner cell'));

    const emptyDom = createDoc(`
      <article>
        <table>
          <tr><td></td><td>Main column</td><td></td></tr>
        </table>
      </article>
    `);
    const sparse = extractPageContent(emptyDom.window.document, 'https://example.com/page');
    assert.equal(sparse.content.includes('| --- |'), false);
    assert.equal(sparse.content, 'Main column');
  });

  test('renders blockquotes, emphasis, line breaks, and horizontal rules', () => {
    const dom = createDoc(`
      <article>
        <blockquote><p>Quoted <strong>bold</strong> and <em>italic</em></p><p>Second line</p></blockquote>
        <hr>
        <p>Before<br>After <b>B</b> and <i>I</i></p>
      </article>
    `);
    const result = extractPageContent(dom.window.document, 'https://example.com/page');

    assert.equal(
      result.content,
      [
        '> Quoted **bold** and *italic*',
        '>',
        '> Second line',
        '',
        '---',
        '',
        'Before',
        'After **B** and *I*',
      ].join('\n')
    );
  });

  test('resolves Markdown links against base href and handles edge cases', () => {
    const dom = createDoc(
      `
      <article>
        <p>Read <a href="guide/intro">the guide</a>.</p>
        <p>Same <a href="https://example.com/docs/same">https://example.com/docs/same</a>.</p>
        <p>Mail <a href="mailto:test@example.com">contact us</a>.</p>
        <p>Icon <a href="/icon"><svg><path/></svg></a></p>
      </article>
    `,
      {
        url: 'https://example.com/start',
        headHtml: '<base href="/docs/">',
      }
    );
    const result = extractPageContent(dom.window.document, 'https://example.com/start');

    assert.ok(result.content.includes('Read [the guide](<https://example.com/docs/guide/intro>).'));
    assert.ok(result.content.includes('Same https://example.com/docs/same.'));
    assert.ok(result.content.includes('Mail contact us.'));
    assert.equal(result.content.includes('[]('), false);
    assert.deepEqual(result.links, [
      'https://example.com/docs/guide/intro',
      'https://example.com/docs/same',
      'https://example.com/icon',
    ]);
  });

  test('escapes inline link labels, wraps destinations, strips credentials, and preserves anchor spacing', () => {
    const dom = createDoc(
      `
      <article>
        <p>See <a href="/wiki/Foo_(bar)">Foo (bar)</a>.</p>
        <p>Inject <a href="/safe">click ](https://evil.example) here</a>.</p>
        <p>Auth <a href="https://user:secret@example.com/private">private doc</a>.</p>
        <p>Click<a href="/spaced"> here </a>now</p>
        <p>Plain<a href="mailto:test@example.com"> email </a>link</p>
      </article>
    `,
      { url: 'https://example.com/page' }
    );
    const result = extractPageContent(dom.window.document, 'https://example.com/page');

    assert.ok(result.content.includes('See [Foo (bar)](<https://example.com/wiki/Foo_(bar)>).'));
    assert.ok(
      result.content.includes(
        'Inject [click \\](https://evil.example) here](<https://example.com/safe>).'
      )
    );
    assert.ok(result.content.includes('Auth [private doc](<https://example.com/private>).'));
    assert.equal(result.content.includes('secret'), false);
    assert.ok(result.content.includes('Click [here](<https://example.com/spaced>) now'));
    assert.ok(result.content.includes('Plain email link'));
    assert.deepEqual(result.links, [
      'https://example.com/wiki/Foo_(bar)',
      'https://example.com/safe',
      'https://example.com/private',
      'https://example.com/spaced',
    ]);
  });

  test('excludes script, style, hidden, and aria-hidden elements in fallback extraction', () => {
    const dom = createDoc(`
      <main>
        <p>Visible main paragraph ${'content '.repeat(35)}</p>
        <script>window.__secret = "leak";</script>
        <style>.x { color: red; }</style>
        <noscript>Enable JS</noscript>
        <template><p>Template content</p></template>
        <svg><text>SVG text</text></svg>
        <iframe src="https://example.com/frame">Frame text</iframe>
        <object>Object text</object>
        <div hidden>Hidden attr text</div>
        <div aria-hidden="true">Aria hidden text</div>
      </main>
    `);
    const embed = dom.window.document.createElement('embed');
    embed.textContent = 'Embed text';
    dom.window.document.querySelector('main').appendChild(embed);
    const result = extractPageContent(dom.window.document, 'https://example.com/page');

    assert.ok(result.content.includes('Visible main paragraph'));
    for (const leaked of [
      '__secret',
      'color: red',
      'Enable JS',
      'Template content',
      'SVG text',
      'Frame text',
      'Object text',
      'Embed text',
      'Hidden attr text',
      'Aria hidden text',
    ]) {
      assert.equal(result.content.includes(leaked), false, `should omit ${leaked}`);
    }
  });

  test('serializes Readability HTML content from mocks and ignores unfiltered textContent', () => {
    const dom = createDoc('<main><p>Fallback</p></main>', {
      headHtml: '<base href="https://example.com/kb/">',
    });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    try {
      dom.window.Readability = class {
        parse() {
          return {
            title: 'KB Article',
            content:
              '<div><h1>Section</h1><p>See <a href="item">details</a>.</p><script>bad()</script></div>',
            textContent: 'Plain text fallback',
          };
        }
      };

      const htmlResult = extractPageContent();
      assert.equal(htmlResult.title, 'KB Article');
      assert.equal(
        htmlResult.content,
        '## Section\n\nSee [details](<https://example.com/kb/item>).'
      );

      dom.window.Readability = class {
        parse() {
          return {
            title: 'Text Only',
            textContent: '   Only text content is provided by Readability.   ',
          };
        }
      };

      const textResult = extractPageContent();
      assert.notEqual(textResult.title, 'Text Only');
      assert.equal(textResult.content, 'Fallback');
    } finally {
      delete globalThis.window;
      delete globalThis.document;
    }
  });

  test('works as a standalone serialized function without outer module references', () => {
    const dom = createDoc(
      '<article><h1>Standalone</h1><p>Works with <code>new Function</code> and <a href="/ok">links</a>.</p></article>',
      { url: 'https://example.com/standalone' }
    );
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    try {
      const isolated = new Function(`return (${extractPageContent.toString()})`)();
      const result = isolated();
      assert.equal(result.title, 'Doc Title');
      assert.equal(
        result.content,
        '## Standalone\n\nWorks with `new Function` and [links](<https://example.com/ok>).'
      );
      assert.deepEqual(result.links, ['https://example.com/ok']);
    } finally {
      delete globalThis.window;
      delete globalThis.document;
    }
  });
});
