import type { Task, TaskReading } from '../../contracts/desktop-task.ts';

export type { TaskReading } from '../../contracts/desktop-task.ts';

// 只保留当前绑定的本地线程状态。页面控件不参与判定。
export function watchDesktopTask(notify: () => void) {
  let threadId: string | null = null;
  let revision = -1;
  let epoch = 0;
  let task: Task = 'unknown';
  let bindingTime = 0;
  let changedByNotification = false;
  let disconnected = false;
  const status = (value: unknown): Task => value === 'active' ? 'busy' : value === 'idle' ? 'idle' : 'unknown';

  function change(next: Task) {
    if (task === next) return;
    task = next;
    epoch++;
    notify();
  }

  function receive(event: MessageEvent) {
    if (event.source !== window || event.origin !== location.origin) return;
    const data = event.data;
    if (data?.hostId !== 'local') return;
    if (data.type === 'codex-app-server-connection-changed' || data.type === 'codex-app-server-initialized' ||
        data.type === 'codex-app-server-fatal-error') {
      if (data.isSnapshot === true && (data.state === 'connected' || data.type === 'codex-app-server-initialized')) return;
      disconnected = data.type === 'codex-app-server-fatal-error' ||
        (data.type === 'codex-app-server-connection-changed' && data.state !== 'connected');
      changedByNotification = false;
      bindingTime = Date.now();
      change('unknown');
      return;
    }
    if (!threadId || disconnected || (typeof data.receivedAtMs === 'number' && data.receivedAtMs < bindingTime)) return;

    if (data.type === 'mcp-notification' && data.params?.threadId === threadId) {
      if (data.method === 'thread/status/changed') {
        changedByNotification = true;
        change(status(data.params?.status?.type));
      } else if (data.method === 'turn/started' || data.method === 'turn/completed' || data.method === 'thread/closed') {
        changedByNotification = true;
        // 完成可以晚于空闲通知。等待明确的线程空闲状态再恢复切换。
        if (data.method !== 'turn/completed' || task !== 'idle') change(data.method === 'turn/started' ? 'busy' : 'unknown');
      }
      return;
    }

    if (data.type !== 'mcp-response' || changedByNotification ||
        (data.requestMethod !== 'thread/read' && data.requestMethod !== 'thread/resume')) return;
    const thread = data.message?.result?.thread;
    if (data.message?.error == null && thread?.id === threadId) change(status(thread.status?.type));
  }

  window.addEventListener('message', receive);
  return {
    bind(id: string | null, version: number) {
      if (threadId === id && revision === version) return;
      threadId = id;
      revision = version;
      bindingTime = Date.now();
      changedByNotification = false;
      task = 'unknown';
      epoch++;
    },
    read(): TaskReading { return { task, epoch }; },
    dispose() { window.removeEventListener('message', receive); },
  };
}
