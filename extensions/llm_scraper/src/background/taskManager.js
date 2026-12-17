import { normalizeUrl } from '../shared/utils.js';
import { TaskState } from './taskState.js';
import { CONFIG } from '../shared/config.js';

const MAX_SUMMARIES = 20;

export class TaskManager {
  constructor() {
    this.tasks = new Map();
    this.subscribers = new Map();
    this.lastSummaries = new Map();
    this.lastMarkdown = new Map();
  }

  createTask(tabId, startingUrl, settings) {
    if (this.tasks.has(tabId)) {
      throw new Error('A task already exists for this tab');
    }

    const task = new TaskState(tabId, startingUrl, settings);
    this.clearTabHistory(tabId);
    this.tasks.set(tabId, task);
    return task;
  }

  getTask(taskId) {
    return this.tasks.get(taskId) ?? null;
  }

  removeTask(taskId) {
    this.tasks.delete(taskId);
  }

  async recordSummary(task, summary, markdown, tabs) {
    const { taskId: tabId, startingUrl } = task;
    const tab = await tabs.get(tabId).catch(() => null);
    if (!tab || task.historyInvalid || normalizeUrl(tab.url) !== startingUrl) {
      return false;
    }

    this.lastSummaries.delete(tabId);
    this.lastMarkdown.delete(tabId);

    const canCopy =
      typeof markdown === 'string' &&
      markdown.length > 0 &&
      markdown.length <= CONFIG.LIMITS.MAX_COPY_CHARS;

    if (canCopy) {
      this.lastMarkdown.set(tabId, markdown);
    }

    this.lastSummaries.set(tabId, {
      url: startingUrl,
      tone: summary.tone ?? 'info',
      status: summary?.status ?? 'Ready',
      processed: summary?.processed ?? 0,
      total: summary?.total ?? 0,
      failed: summary?.failed ?? 0,
      skipped: summary?.skipped ?? 0,
      logs: Array.isArray(summary?.logs) ? [...summary.logs] : [],
      hasMarkdown: canCopy,
    });

    while (this.lastSummaries.size > MAX_SUMMARIES) {
      const oldestKey = this.lastSummaries.keys().next().value;
      this.lastSummaries.delete(oldestKey);
      this.lastMarkdown.delete(oldestKey);
    }
    return canCopy;
  }

  getSummary(tabId, url) {
    const summary = this.lastSummaries.get(tabId);
    // Chrome can omit the URL change when access to the previous origin expires.
    if (summary && url !== undefined && normalizeUrl(url) !== summary.url) {
      this.clearTabHistory(tabId);
      return null;
    }
    return summary ?? null;
  }

  getLastMarkdown(tabId, url) {
    return this.getSummary(tabId, url)?.hasMarkdown ? this.lastMarkdown.get(tabId) : null;
  }

  clearTabHistory(tabId) {
    const task = this.tasks.get(tabId);
    if (task) {
      task.historyInvalid = true;
    }
    this.lastSummaries.delete(tabId);
    this.lastMarkdown.delete(tabId);
  }

  subscribe(taskId, port) {
    if (!this.subscribers.has(taskId)) {
      this.subscribers.set(taskId, new Set());
    }
    this.subscribers.get(taskId).add(port);
  }

  unsubscribe(port) {
    for (const [taskId, ports] of this.subscribers.entries()) {
      ports.delete(port);
      if (ports.size === 0) {
        this.subscribers.delete(taskId);
      }
    }
  }

  sendStatus(taskId, data) {
    const task = this.tasks.get(taskId);
    if (task && data && typeof data === 'object') {
      if (typeof data.status === 'string' && data.status) {
        task.lastStatus = data.status;
        task.lastTone = data.tone ?? 'info';
      }
      if (typeof data.debug === 'string' && data.debug) {
        task.addLog(data.debug);
      }
    }

    if (!this.subscribers.has(taskId)) {
      return;
    }

    const ports = this.subscribers.get(taskId);
    const inactive = [];

    for (const port of ports) {
      try {
        port.postMessage({ tone: 'info', ...data });
      } catch {
        inactive.push(port);
      }
    }

    if (inactive.length > 0) {
      for (const port of inactive) {
        ports.delete(port);
      }
      if (ports.size === 0) {
        this.subscribers.delete(taskId);
      }
    }
  }
}
