/**
 * Builds markdown output from scraped content
 */
export class MarkdownBuilder {
  constructor() {
    this.pages = [];
    this.failures = [];
  }

  /**
   * Adds a page to the builder
   * @param {string} url - The page URL
   * @param {string} title - The page title
   * @param {string} content - The page content
   */
  addPage(url, title, content) {
    this.pages.push({
      url,
      title: title || url,
      content: content || '',
    });
  }

  /**
   * Adds multiple pages from a content map
   * @param {Map} contentMap - Map of URL to content data
   */
  addFromContentMap(contentMap) {
    for (const [url, data] of contentMap) {
      this.addPage(url, data.title, data.textContent);
    }
  }

  /**
   * Records a failed page for inclusion in the failure summary
   * @param {string} url - The failed page URL
   * @param {string} reason - Failure reason
   */
  addFailure(url, reason) {
    if (!url) {
      return;
    }
    this.failures.push({
      url: String(url),
      reason: String(reason || 'Unknown error'),
    });
  }

  /**
   * Records multiple failures from an iterable of [url, reason] entries
   * @param {Map|Iterable} failureMap - Failure entries
   */
  addFailures(failureMap) {
    if (!failureMap) {
      return;
    }
    for (const [url, reason] of failureMap) {
      this.addFailure(url, reason);
    }
  }

  /**
   * Builds the markdown string
   * @returns {string} - The complete markdown document
   */
  build() {
    const failureSummary = this.buildFailureSummary();
    if (this.pages.length === 0) {
      if (!failureSummary) {
        return '# No Content\n\nNo pages were successfully scraped.';
      }
      return `# No Content\n\nNo pages were successfully scraped.\n\n${failureSummary}`;
    }

    return [this.buildTableOfContents(), this.buildContent(), failureSummary].join('');
  }

  /**
   * Encodes characters that would break an angle-bracketed Markdown destination
   * @param {string} url - URL to encode
   * @returns {string}
   */
  encodeDestination(url) {
    return String(url ?? '')
      .replace(/\\/g, '%5C')
      .replace(/</g, '%3C')
      .replace(/>/g, '%3E')
      .replace(/\r/g, '%0D')
      .replace(/\n/g, '%0A')
      .replace(/\s/g, (ch) => encodeURIComponent(ch));
  }

  /**
   * Builds the table of contents section
   * @returns {string}
   */
  buildTableOfContents() {
    const parts = ['# Table of Contents\n\n'];

    this.pages.forEach((page, index) => {
      const title = this.escapeMarkdown(page.title);
      const destination = this.encodeDestination(page.url);
      parts.push(`${index + 1}. [${title}](<${destination}>)\n`);
    });

    parts.push('\n---\n\n');
    return parts.join('');
  }

  /**
   * Builds the content section
   * @returns {string}
   */
  buildContent() {
    const parts = [];

    this.pages.forEach((page) => {
      const safeUrl = String(page.url ?? '').replace(/[\r\n]+/g, '');
      parts.push(
        `# ${this.escapeMarkdown(page.title)}\n`,
        `**URL:** ${safeUrl}\n\n`,
        `${page.content}\n\n`,
        '---\n\n'
      );
    });

    return parts.join('');
  }

  /**
   * Builds the failed pages summary section
   * @returns {string}
   */
  buildFailureSummary() {
    if (this.failures.length === 0) {
      return '';
    }

    const parts = ['# Failed Pages\n\n'];
    for (const failure of this.failures) {
      const safeUrl = this.encodeDestination(failure.url);
      const safeReason = this.escapeMarkdown(failure.reason);
      parts.push(`- <${safeUrl}> — ${safeReason}\n`);
    }

    return parts.join('');
  }

  /**
   * Escapes special markdown characters in text
   * @param {string} text - Text to escape
   * @returns {string}
   */
  escapeMarkdown(text) {
    if (!text) {
      return '';
    }
    // Only escape characters that would break markdown structure
    return text
      .replace(/\r\n/g, ' ')
      .replace(/[\r\n]/g, ' ')
      .replace(/\\/g, '\\\\')
      .replace(/`/g, '\\`')
      .replace(/\*/g, '\\*')
      .replace(/_/g, '\\_')
      .replace(/\[/g, '\\[')
      .replace(/\]/g, '\\]')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }
}
