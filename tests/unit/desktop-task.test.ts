import assert from 'node:assert/strict';
import test from 'node:test';
import { watchDesktopTask } from '../../src/frontend/shell/desktop-task-observer.ts';
import { threadA, threadB } from '../fixtures/metrics-fixtures.ts';

test('only current local structured task status can authorize idle', t => {
  const host = new EventTarget();
  t.mock.method(Date, 'now', () => 2000);
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'window', { value: host, configurable: true });
  Object.defineProperty(globalThis, 'location', { value: { origin: 'app://local' }, configurable: true });
  let bumps = 0;
  const watcher = watchDesktopTask(() => { bumps++; });
  t.after(() => {
    watcher.dispose();
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    if (originalLocation) Object.defineProperty(globalThis, 'location', originalLocation);
    else Reflect.deleteProperty(globalThis, 'location');
  });
  function emit(data: object, origin = 'app://local') {
    const event = new Event('message');
    Object.assign(event, { data: { hostId: 'local', ...data }, source: host, origin });
    host.dispatchEvent(event);
  }
  const status = (threadId: string, type: string) => ({
    type: 'mcp-notification', method: 'thread/status/changed', params: { threadId, status: { type } },
  });
  const snapshot = (threadId: string) => ({
    type: 'mcp-response', requestMethod: 'thread/read', message: { result: { thread: { id: threadId, status: { type: 'idle' } } } },
  });
  watcher.bind(threadA, 1);
  emit(status(threadB, 'idle'));
  emit({ ...status(threadA, 'idle'), hostId: 'remote' });
  emit(status(threadA, 'idle'), 'app://other');
  emit({ ...snapshot(threadA), receivedAtMs: 1999 });
  assert.equal(watcher.read().task, 'unknown');
  emit(snapshot(threadA));
  assert.equal(watcher.read().task, 'idle');
  const initial = watcher.read().epoch;
  emit({ type: 'mcp-notification', method: 'turn/started', params: { threadId: threadA } });
  emit(snapshot(threadA));
  assert.deepEqual(watcher.read(), { task: 'busy', epoch: initial + 1 });
  emit({ type: 'mcp-notification', method: 'turn/completed', params: { threadId: threadA } });
  assert.equal(watcher.read().task, 'unknown');
  emit(status(threadA, 'idle'));
  assert.equal(watcher.read().task, 'idle');
  emit({ type: 'codex-app-server-connection-changed', state: 'disconnected' });
  emit(status(threadA, 'idle'));
  assert.equal(watcher.read().task, 'unknown');
  emit({ type: 'codex-app-server-connection-changed', state: 'connected' });
  emit(snapshot(threadA));
  watcher.bind(threadB, 2);
  emit(status(threadA, 'idle'));
  assert.equal(watcher.read().task, 'unknown');
  emit(status(threadB, 'idle'));
  assert.equal(watcher.read().task, 'idle');
  assert.equal(bumps, 7);
});
