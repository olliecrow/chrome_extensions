import { describe, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { TaskManager } from '../src/background/taskManager.js';

describe('TaskManager', () => {
  test('creates, gets, and removes tasks by tab id', () => {
    const manager = new TaskManager();
    const task = manager.createTask(10, 'https://example.com', {});

    assert.equal(manager.getTask(10), task);
    assert.throws(
      () => manager.createTask(10, 'https://example.com/again', {}),
      /A task already exists/
    );

    manager.removeTask(10);
    assert.equal(manager.getTask(10), null);
  });

  test('sends status to subscribers and removes inactive ports', () => {
    const manager = new TaskManager();
    const activePort = { postMessage: mock.fn() };
    const inactivePort = {
      postMessage: mock.fn(() => {
        throw new Error('Port closed');
      }),
    };

    manager.subscribe(1, activePort);
    manager.subscribe(1, inactivePort);
    manager.sendStatus(1, { status: 'Working' });
    manager.sendStatus(1, { status: 'Still working' });

    assert.equal(activePort.postMessage.mock.callCount(), 2);
    assert.equal(inactivePort.postMessage.mock.callCount(), 1);
  });

  test('unsubscribes a port from every task and prunes empty sets', () => {
    const manager = new TaskManager();
    const port = { postMessage: mock.fn() };
    const otherPort = { postMessage: mock.fn() };

    manager.subscribe(1, port);
    manager.subscribe(2, port);
    manager.subscribe(2, otherPort);
    manager.unsubscribe(port);

    assert.equal(manager.subscribers.has(1), false);
    assert.equal(manager.subscribers.has(2), true);

    manager.sendStatus(1, { status: 'One' });
    manager.sendStatus(2, { status: 'Two' });

    assert.equal(port.postMessage.mock.callCount(), 0);
    assert.equal(otherPort.postMessage.mock.callCount(), 1);
  });

  test('removeTask clears the task while keeping active subscribers until unsubscribe', () => {
    const manager = new TaskManager();
    const port = { postMessage: mock.fn() };
    manager.createTask(1, 'https://example.com', {});
    manager.subscribe(1, port);

    manager.removeTask(1);

    assert.equal(manager.getTask(1), null);
    assert.equal(manager.subscribers.has(1), true);
    manager.sendStatus(1, { status: 'Run 2 update' });
    assert.equal(port.postMessage.mock.callCount(), 1);

    manager.unsubscribe(port);
    assert.equal(manager.subscribers.has(1), false);
  });

  test('rejects unsupported starting URLs', () => {
    const manager = new TaskManager();

    assert.throws(
      () => manager.createTask(1, 'chrome://extensions', {}),
      /Starting URL must use HTTP or HTTPS/
    );
  });

  test('records logs and lastStatus even without subscribers and bounds summary cache to 20 tabs', async () => {
    const manager = new TaskManager();
    const task = manager.createTask(1, 'https://example.com', {});
    manager.sendStatus(1, { status: 'Working hard', debug: 'Fetched root' });

    assert.equal(task.lastStatus, 'Working hard');
    assert.deepEqual(task.logs, ['Fetched root']);

    for (let tabId = 1; tabId <= 25; tabId += 1) {
      await manager.recordSummary(
        { taskId: tabId, startingUrl: task.startingUrl },
        { status: `Done ${tabId}`, processed: 1, total: 1, failed: 0, skipped: 0, logs: [] },
        `# Output ${tabId}`,
        { get: async () => ({ url: task.startingUrl }) }
      );
    }

    assert.equal(manager.lastSummaries.size, 20);
    assert.equal(manager.getSummary(1), null);
    assert.equal(manager.getLastMarkdown(1), null);
    assert.equal(manager.getSummary(25).status, 'Done 25');
    assert.equal(manager.getLastMarkdown(25), '# Output 25');

    manager.clearTabHistory(25);
    assert.equal(manager.getSummary(25), null);
    assert.equal(manager.getLastMarkdown(25), null);

    await manager.recordSummary(
      { taskId: 26, startingUrl: task.startingUrl },
      { status: 'Ignored' },
      '# Ignored',
      {
        get: async () => {
          throw new Error('closed');
        },
      }
    );
    assert.equal(manager.getSummary(26), null);
  });

  test('removes subscriber set when the only subscriber port throws on sendStatus', () => {
    const manager = new TaskManager();
    const brokenPort = {
      postMessage: mock.fn(() => {
        throw new Error('Port disconnected');
      }),
    };

    manager.subscribe(99, brokenPort);
    assert.equal(manager.subscribers.has(99), true);
    manager.sendStatus(99, { status: 'Ping' });
    assert.equal(manager.subscribers.has(99), false);
  });
});
